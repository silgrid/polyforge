// carries: packages/ui/src/settings/settings/HarnessEnv.tsx packages/ui/src/settings/settings/SettingsModels.tsx packages/settings/src/harness-env.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { pickSettings, settingsPage } from './settings-nav.ts';
import { secretLikeName } from '@polyforge/contract';

// 设置 › Harness › Pi / Claude Code › 环境变量 (HarnessEnv.tsx: a tab of each Harness, read once each time
// it shows) against a scripted /api/settings/harness-env in the shapes of the host's harness-env.ts (its own test runs
// them against a temporary HOME and state).

const detail = settingsPage;
const section = (page: Page) => detail(page).getByRole('region', { name: '环境变量', exact: true });

type Row = { name: string; managed?: 'gateway' | 'signin' | 'reserved'; value?: string };
type Side = { version: string; rows: Row[]; error?: string };

/** A scripted host: its two lists, the values it keeps, and every request the page sent. */
function host() {
  const values: Record<string, Record<string, string>> = {
    claude: { ANTHROPIC_BASE_URL: 'https://gw.example.test', ANTHROPIC_AUTH_TOKEN: 'synthetic-token', OWN_SECRET: 'synthetic-own-value' },
    pi: {},
  };
  const state = { version: 1, gets: 0, refuse: undefined as string | undefined, broken: undefined as string | undefined,
    notFound: false, managed: {} as Record<string, Row['managed']> };
  const posts: Record<string, unknown>[] = [];
  const side = (harness: string): Side => ({
    version: `v${state.version}`,
    // The host lists a plain variable's value; one named like a secret, or a managed one, by name only.
    rows: harness === 'claude' && state.broken ? [] : Object.entries(values[harness]!).map(([name, value]) => state.managed[name] ? { name, managed: state.managed[name] }
      : harness === 'claude' && name.startsWith('ANTHROPIC_') ? { name, managed: 'gateway' as const }
        : secretLikeName(name) ? { name } : { name, value }),
    ...(harness === 'claude' && state.broken ? { error: state.broken } : {}),
  });
  const snapshot = () => ({ claude: side('claude'), pi: side('pi') });
  return { values, state, posts, snapshot, async install(page: Page) {
    await page.route('**/api/settings/harness-env', async route => {
      if (route.request().method() === 'GET') {
        state.gets++;
        if (state.notFound) return route.fulfill({ status: 404, json: { error: 'Not found.' } });
        return route.fulfill({ json: snapshot() });
      }
      if (state.notFound) return route.fulfill({ status: 404, json: { error: 'Not found.' } });
      const body = route.request().postDataJSON() as Record<string, string>;
      posts.push(body);
      if (state.refuse) return route.fulfill({ status: 409, json: { error: state.refuse } });
      const own = values[body.harness]!;
      if (body.action === 'reveal') return route.fulfill({ json: { value: own[body.name] } });
      if (body.version !== `v${state.version}`) return route.fulfill({ status: 409, json: { error: '环境变量已变更，请刷新后重试。' } });
      if (body.action === 'set') own[body.name] = body.value!;
      else delete own[body.name];
      state.version++;
      await route.fulfill({ json: snapshot() });
    });
  } };
}

/** Harness › `harness` › 环境变量. */
async function openEnv(page: Page, harness: 'Pi' | 'Claude Code') {
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await pickSettings(page, 'Harness', 'Pi');
  await pickSettings(page, 'Harness', harness);
  await detail(page).getByRole('tab', { name: '环境变量', exact: true }).click();
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('Claude Code\'s 环境变量: masked values, 显示 once, Enter replaces, 添加变量, 删除 after a confirmation; the gateway\'s pair read only', async ({ page }) => {
  const fixture = host();
  await fixture.install(page);
  await openEnv(page, 'Claude Code');
  const env = section(page);
  await expect(env.locator('.pf-set-row').first()).toBeVisible();
  await expect(env.locator('[data-env]')).toHaveCount(3);
  await expect(env.getByRole('button', { name: /^说明：/ })).toHaveCount(0);
  await expect(settingsPage(page).getByText('对新会话生效，运行中的会话要重开。', { exact: true })).toBeVisible();
  // The gateway's pair: named, owned by 授权状态, neither shown nor deletable here.
  const token = env.locator('[data-env="ANTHROPIC_AUTH_TOKEN"]');
  await expect(token).toContainText('由「授权状态」的网关管理');
  await expect(token.getByRole('button')).toHaveCount(0);
  // The owner's own: masked until 显示, which reads it once; 隐藏 masks it again.
  const own = env.locator('[data-env="OWN_SECRET"]');
  await expect(page.getByText('synthetic-own-value')).toHaveCount(0);
  await own.getByRole('button', { name: '显示 OWN_SECRET', exact: true }).click();
  await expect(own.getByText('synthetic-own-value', { exact: true })).toBeVisible();
  expect(fixture.posts.at(-1)).toEqual({ action: 'reveal', harness: 'claude', name: 'OWN_SECRET' });
  await own.getByRole('button', { name: '隐藏 OWN_SECRET', exact: true }).click();
  await expect(page.getByText('synthetic-own-value')).toHaveCount(0);
  // A new value and Enter replace it, with the version the list was read at.
  await own.getByLabel('OWN_SECRET', { exact: true }).fill('replaced');
  await own.getByLabel('OWN_SECRET', { exact: true }).press('Enter');
  await expect.poll(() => fixture.values.claude!.OWN_SECRET).toBe('replaced');
  expect(fixture.posts.at(-1)).toEqual({ action: 'set', harness: 'claude', name: 'OWN_SECRET', value: 'replaced', version: 'v1' });
  // 添加变量: a bad name is refused in place; a good one is added.
  await env.getByRole('button', { name: '添加变量', exact: true }).click();
  await env.getByLabel('变量名', { exact: true }).fill('1BAD');
  await env.getByLabel('变量名', { exact: true }).press('Enter');
  await expect(env).toContainText('变量名只能包含字母、数字和下划线，不能以数字开头。');
  await env.getByLabel('变量名', { exact: true }).fill('CLAUDE_CODE_AUTO_MODE_SERVER');
  await env.getByLabel('值', { exact: true }).fill('0');
  await env.getByLabel('值', { exact: true }).press('Enter');
  await expect(env.locator('[data-env="CLAUDE_CODE_AUTO_MODE_SERVER"]')).toBeVisible();
  expect(fixture.posts.at(-1)).toEqual({ action: 'set', harness: 'claude', name: 'CLAUDE_CODE_AUTO_MODE_SERVER', value: '0', version: 'v2' });
  // 删除 asks first; 取消 keeps it, 删除 removes it.
  const added = env.locator('[data-env="CLAUDE_CODE_AUTO_MODE_SERVER"]');
  await added.getByRole('button', { name: '删除 CLAUDE_CODE_AUTO_MODE_SERVER', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除 CLAUDE_CODE_AUTO_MODE_SERVER？' });
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(added).toBeVisible();
  await added.getByRole('button', { name: '删除 CLAUDE_CODE_AUTO_MODE_SERVER', exact: true }).click();
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(added).toHaveCount(0);
  expect(fixture.posts.at(-1)).toEqual({ action: 'delete', harness: 'claude', name: 'CLAUDE_CODE_AUTO_MODE_SERVER', version: 'v3' });
  // A refused write says why and reads the list again, so the next write carries the current version.
  fixture.state.refuse = '环境变量已变更，请刷新后重试。';
  const gets = fixture.state.gets;
  await own.getByLabel('OWN_SECRET', { exact: true }).fill('again');
  await own.getByLabel('OWN_SECRET', { exact: true }).press('Enter');
  await expect(own).toContainText('环境变量已变更，请刷新后重试。');
  await expect.poll(() => fixture.state.gets).toBeGreaterThan(gets);
});

test('an older host without 环境变量 settings says to upgrade on a read', async ({ page }) => {
  const fixture = host();
  fixture.state.notFound = true;
  await fixture.install(page);
  await openEnv(page, 'Claude Code');
  await expect(section(page)).toContainText('此主机版本没有环境变量设置，请先升级主机。');
});

test('a host that answers 404 to an environment write says to upgrade', async ({ page }) => {
  const fixture = host();
  await fixture.install(page);
  await openEnv(page, 'Claude Code');
  fixture.state.notFound = true;
  const own = section(page).locator('[data-env="OWN_SECRET"]');
  await own.getByLabel('OWN_SECRET', { exact: true }).fill('replaced');
  await own.getByLabel('OWN_SECRET', { exact: true }).press('Enter');
  await expect(own).toContainText('此主机版本没有环境变量设置，请先升级主机。');
});

test('a settings.json the host cannot read is only reported, never edited; 重新读取 reads it again', async ({ page }) => {
  const fixture = host();
  fixture.state.broken = '无法读取原生配置，请检查文件格式和权限。';
  await fixture.install(page);
  await openEnv(page, 'Claude Code');
  const env = section(page);
  await expect(env.getByRole('alert')).toContainText('无法读取 ~/.claude/settings.json：无法读取原生配置，请检查文件格式和权限。');
  await expect(env.getByRole('button', { name: '添加变量' })).toHaveCount(0);
  fixture.state.broken = undefined;
  await env.getByRole('button', { name: '重新读取', exact: true }).click();
  await expect(env.locator('[data-env="OWN_SECRET"]')).toBeVisible();
  await expect(env.getByRole('button', { name: '添加变量', exact: true })).toBeVisible();
});

test('Pi\'s 环境变量 are a list of its own', async ({ page }) => {
  const fixture = host();
  await fixture.install(page);
  await openEnv(page, 'Pi');
  const env = section(page);
  await expect(env).toContainText('还没有环境变量。');
  await env.getByRole('button', { name: '添加变量', exact: true }).click();
  await env.getByLabel('变量名', { exact: true }).fill('HTTPS_PROXY');
  await env.getByLabel('值', { exact: true }).fill('http://proxy.example.test:3128');
  await env.getByLabel('值', { exact: true }).press('Enter');
  await expect(env.locator('[data-env="HTTPS_PROXY"]').getByLabel('HTTPS_PROXY', { exact: true })).toHaveValue('http://proxy.example.test:3128');
  expect(fixture.posts.at(-1)).toEqual({ action: 'set', harness: 'pi', name: 'HTTPS_PROXY', value: 'http://proxy.example.test:3128', version: 'v1' });
  expect(fixture.values.claude!.HTTPS_PROXY).toBeUndefined();
});

test('a sign-in written by hand offers no button; a reserved name may be deleted; a revealed value goes when the tab is left', async ({ page }) => {
  const fixture = host();
  // No gateway marker: the owner's own API key, which 授权状态 also leaves to the owner (harness-env.ts rowsOf).
  fixture.values.claude = { ANTHROPIC_API_KEY: 'synthetic-api-key', PATH: '/tmp/own', OWN_SECRET: 'synthetic-own-value' };
  fixture.state.managed = { ANTHROPIC_API_KEY: 'signin', PATH: 'reserved' };
  await fixture.install(page);
  await openEnv(page, 'Claude Code');
  const env = section(page);
  const key = env.locator('[data-env="ANTHROPIC_API_KEY"]');
  await expect(key).toContainText('认证变量，在「授权状态」管理');
  await expect(key.getByRole('button')).toHaveCount(0);
  const reserved = env.locator('[data-env="PATH"]');
  await expect(reserved).toContainText('polyforge 自用，不能修改');
  await expect(reserved.getByRole('button', { name: '删除 PATH', exact: true })).toBeVisible();
  // A value shown, then another tab and back: masked again, and not left in the page.
  const own = env.locator('[data-env="OWN_SECRET"]');
  await own.getByRole('button', { name: '显示 OWN_SECRET', exact: true }).click();
  await expect(own.getByText('synthetic-own-value', { exact: true })).toBeVisible();
  await detail(page).getByRole('tab', { name: '模型', exact: true }).click();
  await expect(page.getByText('synthetic-own-value')).toHaveCount(0);
  await detail(page).getByRole('tab', { name: '环境变量', exact: true }).click();
  await expect(own.getByRole('button', { name: '显示 OWN_SECRET', exact: true })).toBeVisible();
  await expect(page.getByText('synthetic-own-value')).toHaveCount(0);
  expect(fixture.posts.filter(post => post.name === 'ANTHROPIC_API_KEY')).toEqual([]);
});

test('a plain variable shows its value and is edited in plain text; one named like a secret stays masked, input too', async ({ page }) => {
  const fixture = host();
  fixture.values.claude = { ENABLE_TOOL_SEARCH: 'true', GITHUB_TOKEN: 'synthetic-secret-value' };
  await fixture.install(page);
  await openEnv(page, 'Claude Code');
  const env = section(page);
  // Plain: the value in place, no 显示, nothing read on its own.
  const plain = env.locator('[data-env="ENABLE_TOOL_SEARCH"]');
  const field = plain.getByLabel('ENABLE_TOOL_SEARCH', { exact: true });
  await expect(field).toHaveValue('true');
  await expect(field).toHaveAttribute('type', 'text');
  await expect(plain.getByRole('button', { name: /^显示/ })).toHaveCount(0);
  await field.fill('false');
  await field.press('Enter');
  await expect.poll(() => fixture.values.claude!.ENABLE_TOOL_SEARCH).toBe('false');
  expect(fixture.posts.at(-1)).toEqual({ action: 'set', harness: 'claude', name: 'ENABLE_TOOL_SEARCH', value: 'false', version: 'v1' });
  await expect(field).toHaveValue('false');
  // Named like a secret: masked, its value only on 显示.
  const secret = env.locator('[data-env="GITHUB_TOKEN"]');
  await expect(page.getByText('synthetic-secret-value')).toHaveCount(0);
  await expect(secret.getByLabel('GITHUB_TOKEN', { exact: true })).toHaveAttribute('type', 'password');
  await secret.getByRole('button', { name: '显示 GITHUB_TOKEN', exact: true }).click();
  await expect(secret.getByText('synthetic-secret-value', { exact: true })).toBeVisible();
  expect(fixture.posts.filter(post => post.action === 'reveal')).toEqual([{ action: 'reveal', harness: 'claude', name: 'GITHUB_TOKEN' }]);
  // 添加变量: the value is typed in plain text for a plain name, masked once the name looks like a secret.
  await env.getByRole('button', { name: '添加变量', exact: true }).click();
  const value = env.getByLabel('值', { exact: true });
  await env.getByLabel('变量名', { exact: true }).fill('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC');
  await expect(value).toHaveAttribute('type', 'text');
  await value.fill('1');
  await env.getByLabel('变量名', { exact: true }).fill('MY_api_key');
  await expect(value).toHaveAttribute('type', 'password');
  await env.getByLabel('变量名', { exact: true }).fill('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC');
  await expect(value).toHaveAttribute('type', 'text');
  await expect(value).toHaveValue('1');
  await value.press('Enter');
  await expect(env.locator('[data-env="CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]').getByLabel('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', { exact: true }))
    .toHaveValue('1');
  expect(fixture.posts.at(-1)).toEqual({ action: 'set', harness: 'claude', name: 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', value: '1', version: 'v2' });
});

test('a long name stays on one line, its value and its buttons beside it', async ({ page }) => {
  const fixture = host();
  fixture.values.claude = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '30', ENABLE_TOOL_SEARCH: 'true',
    CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: 'synthetic-secret-value' };
  await fixture.install(page);
  await openEnv(page, 'Claude Code');
  const rows = section(page).locator('[data-env]');
  await expect(rows).toHaveCount(4);
  const shape = () => rows.evaluateAll(all => all.map(row => {
    const top = (node: Element) => node.getBoundingClientRect().top;
    const middle = (node: Element) => top(node) + node.getBoundingClientRect().height / 2;
    const [code, input] = [row.querySelector('code')!, row.querySelector('input')!];
    const buttons = [...row.querySelectorAll('button')].filter(button => !button.closest('.pf-inline'));
    const range = document.createRange();
    range.selectNodeContents(code);
    return { lines: new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size, left: Math.round(input.getBoundingClientRect().left),
      level: buttons.length > 0 && buttons.every(button => Math.abs(middle(button) - middle(input)) <= 2) };
  }));
  const inline = [1, 1, 1, 1].map(lines => ({ lines, level: true }));
  const lined = async () => (await shape()).map(({ lines, level }) => ({ lines, level }));
  const before = await shape();
  expect(await lined()).toEqual(inline);
  // The three plain rows start their fields at one place; the secret's makes room for 显示.
  expect(new Set(before.slice(0, 3).map(row => row.left)).size).toBe(1);
  // Typing and a refused save move nothing: the reason goes under the field.
  const field = section(page).getByLabel('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', { exact: true });
  await field.fill('2');
  expect(await shape()).toEqual(before);
  fixture.state.refuse = "EACCES: permission denied, open '/root/.claude/settings.json'";
  await field.press('Enter');
  await expect(section(page).getByText(/EACCES/)).toBeVisible();
  expect(await shape()).toEqual(before);
});
