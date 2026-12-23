// carries: packages/ui/src/settings/settings/ConnectionForm.tsx packages/ui/src/settings/settings/SettingsSubagents.tsx packages/ui/src/settings/settings/SettingsSubagentTypes.tsx packages/ui/src/settings/settings/HarnessEnv.tsx packages/ui/src/settings/settings/HarnessInstructions.tsx apps/desktop/src/renderer/settings/AihubUpgrade.tsx packages/ui/src/hub/SettingsProjects.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { goToSettings, settingsDialog as settings } from './settings-nav.ts';

// The S6 settings pages at 390 wide (narrow desktop): new card rows, opened forms and lists stay inside the content column.
const content = (page: Page) => settings(page).locator('.pf-settings-content');

async function signIn(page: Page, data: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const drawer = page.getByRole('button', { name: '会话导航', exact: true });
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(settings(page)).toBeVisible();
}

async function fits(page: Page, name: string) {
  const box = await content(page).evaluate(element => ({
    scroll: element.scrollWidth, client: element.clientWidth,
    outside: [...element.querySelectorAll<HTMLElement>('*')].filter(child => {
      const rect = child.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      return rect.width > 0 && child.checkVisibility() && (rect.right > bounds.right + 1 || rect.left < bounds.left - 1);
    }).map(child => `${child.tagName.toLowerCase()}.${child.className}`).slice(0, 5),
  }));
  expect(box.scroll, `${name} scrollWidth`).toBeLessThanOrEqual(box.client);
  expect(box.outside, `${name} sticks out`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
}

const subagents = {
  harnesses: { pi: { enabled: true, limit: { value: 8, min: 1, max: 32, default: 8 },
    model: { value: 'parent', options: [{ value: 'parent', label: '跟随父会话' }, { value: 'default', label: '主机默认回退链' }],
      effective: { kind: 'chain', model: 'fixture/swift', label: 'Fast Model · fixture', thinking: 'high' } } } },
  types: { dir: '/home/station/.pi/agent/polyforge/agents', truncated: false, items: [
    { file: '/home/station/.pi/agent/polyforge/agents/workbench.md', name: 'workbench', valid: true, errors: [],
      fields: { name: 'workbench', description: '研究代码库并给出改动计划', piTools: ['read'], model: 'inherit' },
      harnesses: { pi: { label: 'Pi', model: '主机默认回退链 → fixture/a-model-with-a-long-name' } } },
    { file: '/home/station/.pi/agent/polyforge/agents/broken.md', name: 'broken', valid: false,
      errors: ['pi-tools 里有不允许的工具：Agent。只能用 read, bash, edit, write, grep, find, ls（子代理不能再派子代理）。'],
      fields: { name: 'broken', description: '一段比较长的自定义类型说明，用来检查窄屏换行', piTools: ['read'], model: 'inherit' } }],
    builtins: [{ name: 'general-purpose', description: 'General-purpose agent' }],
    tools: { pi: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'], claude: ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob'] },
    thinking: ['off', 'low', 'high'] },
};

test.describe('Harness and AIHub settings pages at 390 wide', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('Harness rows, forms, types, env and instructions stay inside the content column', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-ui-settings', 'runs once at 390 narrow desktop');
    await page.route('**/api/settings/subagents', route => route.fulfill({ json: subagents }));
    await page.route('**/api/settings/harness-env', route => route.fulfill({ json: {
      claude: { version: 'v1', rows: [
        { name: 'ANTHROPIC_AUTH_TOKEN', managed: 'gateway' },
        { name: 'ENABLE_TOOL_SEARCH', value: 'true' },
        { name: 'GITHUB_TOKEN' },
        { name: 'A_VERY_LONG_PLAIN_ENVIRONMENT_VARIABLE_NAME', value: 'https://gateway.example.test/a/very/long/value/that/keeps/wrapping/inside/the/card' },
      ] },
      pi: { version: 'v1', rows: [
        { name: 'ANTHROPIC_AUTH_TOKEN', managed: 'gateway' },
        { name: 'ENABLE_TOOL_SEARCH', value: 'true' },
        { name: 'GITHUB_TOKEN' },
        { name: 'A_VERY_LONG_PLAIN_ENVIRONMENT_VARIABLE_NAME', value: 'https://gateway.example.test/a/very/long/value/that/keeps/wrapping/inside/the/card' },
      ] },
    } }));
    await page.route('**/api/settings/harness-instructions', route => route.fulfill({ json: {
      claude: { file: '~/.claude/CLAUDE.md', exists: true, content: '# 规则\n- 用中文回答\n', version: 'c1' },
      pi: { file: '~/.pi/agent/AGENTS.md', exists: false, content: '', version: 'missing' },
    } }));
    await page.route('**/api/settings/connections', route => route.fulfill({ json: { connections: [{
      id: 'conn-1', version: 'v1', name: '一个名字很长很长的团队网关连接', harness: 'pi', authentication: 'third-party',
      protocol: 'openai-completions', address: 'https://gateway.example.test/v1', hasApiKey: true, models: [{ id: 'fixture-chat' }],
      status: { label: '已配置', tone: 'green' },
    }] } }));
    await signIn(page);
    await goToSettings(page, 'Harness');
    const auth = settings(page).getByRole('region', { name: '授权状态（登录）', exact: true });
    await fits(page, '授权状态');
    await auth.getByRole('button', { name: '添加连接', exact: true }).click();
    await fits(page, '连接表单');
    await page.keyboard.press('Escape');
    await settings(page).getByRole('tab', { name: '子代理', exact: true }).click();
    await expect(settings(page).getByRole('region', { name: '可用类型', exact: true })).toBeVisible();
    await fits(page, '子代理与可用类型');
    await settings(page).getByRole('tab', { name: '环境变量', exact: true }).click();
    await page.getByRole('button', { name: '显示 GITHUB_TOKEN', exact: true }).click();
    await fits(page, '环境变量');
    await settings(page).getByRole('tab', { name: 'AGENTS.md', exact: true }).click();
    await fits(page, 'AGENTS.md');
    await settings(page).getByRole('tab', { name: '子代理', exact: true }).click();
    await settings(page).getByRole('button', { name: /^说明：每个会话同时运行的上限/ }).click();
    await expect(page.locator('[role="tooltip"]:visible')).toBeVisible();
    await fits(page, '子代理说明');
    await page.keyboard.press('Escape');
  });

  test('HubProjects and AIHub version section stay inside the content column', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-ui-settings', 'runs once at 390 narrow desktop');
    await page.addInitScript(() => {
      const win = window as unknown as Record<string, unknown>;
      const target = { host: 'hub.example.test', port: 22, user: 'root' };
      const calls: unknown[][] = [];
      win.__fakeCalls = calls;
      win.polyforgeClient = {
        setThemeSource() {},
        workstations: {
          list: async () => [], refresh: async () => [], onChange: () => () => {}, generateKey: async () => 'k',
          test: async () => ({ ok: true }), add: async () => ({ ok: true }), open: async () => ({ ok: true }), update: async () => ({ ok: true }),
          remove: async () => ({ ok: true }), signInAgain: async () => ({ ok: true }),
        },
        remoteInstall: {
          identity: async () => ({ publicKey: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:mac', appendCommand: 'echo key' }),
          targets: async () => ({}),
          connect: async () => ({ ok: true, session: 's', hostKey: {}, keyAdded: false }),
          close: async () => {},
          aihubTargets: async () => ({ 'https://hub.example.test': target }),
          saveAihubTarget: async () => ({ ok: true, target }),
          forgetAihubTarget: async () => {},
          checkAihubUpgrade: async () => ({ ok: true, arch: 'amd64', containers: [{ name: 'aihub', version: 'v0.3.0-dev.31' }], latest: { version: '0.3.0-rc.1' } }),
          startAihubUpgrade: async () => ({ ok: true, job: { aihub: 'https://hub.example.test', kind: 'drill', version: '0.3.0-rc.1', phase: 'connect', lines: [], plan: [], started: 1 } }),
          aihubUpgradeJob: async () => null,
          dismissAihubUpgrade: async () => {},
          onAihubUpgrade: () => () => {},
        },
      };
    });
    const team = { profile: 'team', state: 'serving', server: 'https://hub.example.test', me: 'usr_root', projects: [] };
    expect((await page.request.post('/__fixture/reset', { data: {
      settings: { cells: [{ id: 'team', name: 'team', state: 'serving', server: 'https://hub.example.test/', limit: 0, effectiveLimit: 8, workspaces: [] }],
        canAddCells: true, canWriteCells: true },
      projects: { users: [{ id: 'usr_root', name: '张三', type: 'human', admin: true }], cells: [
        { ...team, projects: [{ name: 'a-very-long-project-name-forty-chars', members: [['usr_root', 'maintainer']] }] }] },
    } })).ok()).toBe(true);
    expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    const drawer = page.getByRole('button', { name: '会话导航', exact: true });
    if (await drawer.isVisible()) await drawer.click();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await goToSettings(page, '连接');
    await expect(settings(page).getByRole('region', { name: 'AIHub team', exact: true })).toBeVisible();
    await fits(page, 'HubProjects');
    await settings(page).getByRole('region', { name: 'AIHub team', exact: true }).getByRole('button', { name: '新建项目', exact: true }).click();
    await fits(page, '新建项目');
    // The project-creation card and the 主主机 card below keep the section gap.
    const gap = await page.evaluate(() => {
      const hub = document.querySelector('.pf-projects-hub .pf-set-card')!.getBoundingClientRect();
      const machines = [...document.querySelectorAll('.pf-set-advanced')].find(el => el.textContent?.includes('主主机'))!.getBoundingClientRect();
      return machines.top - hub.bottom;
    });
    expect(gap).toBeGreaterThanOrEqual(20);
    const version = settings(page).getByRole('region', { name: '版本与升级', exact: true });
    await version.scrollIntoViewIfNeeded();
    await version.getByRole('button', { name: '检查', exact: true }).click();
    await expect(version).toContainText('最新版本 0.3.0-rc.1');
    await fits(page, '版本与升级');
  });
});
