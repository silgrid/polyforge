// carries: packages/ui/src/hub/SettingsPools.tsx, packages/ui/src/hub/pools-model.ts, packages/ui/src/hub/settings-pools.css, packages/ui/src/hub/SettingsPolyforge.tsx, packages/ui/src/hub/users-client.ts, packages/ui/src/kit/settings/types.ts, apps/desktop/src/renderer/settings/nav.tsx, apps/desktop/src/renderer/settings/DesktopMenu.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { DashboardLive, DashboardMachines } from '@polyforge/contract';
import { signIn as enter } from './page-fixture.ts';
import { aihubRows, goToSettings, settingsDialog as settings, settingsPage, settingsTab, settingsTabs } from './settings-nav.ts';

const aihubRow = (page: Page, profile: string) => aihubRows(page).filter({ hasText: new RegExp(`^${profile}`) });
const admin = { profile: 'team', state: 'serving', server: 'https://hub.example.test', me: 'usr_root', projects: [] };
const writer = { profile: 'default', state: 'serving', server: 'https://other.example.test', me: 'usr_me', projects: [] };
const settingsCells = (cells: { profile: string; server: string }[]) => ({
  cells: cells.map(({ profile, server }) => ({
    id: profile, name: profile, state: 'serving', server, limit: 0, effectiveLimit: 8, workspaces: [],
  })),
});

type PoolRequest = { method: string; path: string; params: Record<string, string>; body?: unknown };

type PoolState = {
  machines: DashboardMachines;
  live: DashboardLive;
  removal?: { status: number; json: Record<string, unknown> };
};

function adminState(overrides: Partial<PoolState> = {}): PoolState {
  const readAt = new Date().toISOString();
  return {
    machines: {
      profile: 'team',
      readAt,
      admin: true,
      staleAfter: 300,
      machines: [
        {
          id: 'dev-1', operator: 'usr_lin', role: 'interactive', launcher: 'workstation', version: '0.3.24',
          heartbeatAt: readAt, heartbeatAgeSeconds: 12, stale: false, items: ['polyforge#286'],
          live: { slots: { busy: 1, max: 4, pending: 0, tasksBusy: 0, tasksMax: 2 }, drain: '' },
        },
        {
          id: 'ci-1', operator: 'usr_wang', role: 'runner', launcher: 'daemon', version: '0.3.24',
          heartbeatAt: readAt, heartbeatAgeSeconds: 25, stale: false, items: ['web#301', 'web#302'],
          live: { slots: { busy: 28, max: 28, pending: 2, tasksBusy: 0, tasksMax: 2 }, drain: '' },
        },
        {
          id: 'gcp-a', operator: 'usr_wang', role: 'runner', launcher: 'daemon', version: '0.3.24',
          heartbeatAt: readAt, heartbeatAgeSeconds: 25, stale: false, items: [],
          live: { slots: { busy: 10, max: 40, pending: 0, tasksBusy: 0, tasksMax: 2 }, drain: 'upgrade' },
        },
        {
          id: 'mac-test', operator: 'usr_chen', role: 'interactive', launcher: 'workstation', version: '0.3.22',
          heartbeatAt: readAt, heartbeatAgeSeconds: 18 * 60, stale: true, items: ['sandbox#401'],
        },
        {
          id: 'old-box', operator: 'usr_chen', role: 'interactive', launcher: 'workstation', version: '0.3.22',
          heartbeatAt: readAt, heartbeatAgeSeconds: 87 * 24 * 3600, stale: true, items: [],
        },
      ],
    },
    live: {
      profile: 'team',
      lens: 'ops',
      readAt,
      asOf: readAt,
      admin: true,
      staleAfter: 120,
      machines: [
        { id: 'dev-1', ageSeconds: 12, stale: false },
        { id: 'ci-1', ageSeconds: 25, stale: false },
      ],
      jobs: [
        { wi: 'wi_1', slug: 'polyforge#286', project: 'polyforge', machine: 'dev-1', step: 'review', round: 1, harness: 'claude', model: 'claude-opus-5-5', stepStartedAt: readAt, throttled: false, state: 'running' },
        { wi: 'wi_2', slug: 'web#301', project: 'web', machine: 'ci-1', step: 'build', round: 1, harness: 'pi', model: 'glm-5.3', stepStartedAt: readAt, throttled: true, state: 'running' },
        { wi: 'wi_3', slug: 'web#302', project: 'web', machine: 'ci-1', step: 'verify', round: 1, harness: 'pi', model: 'glm-5.3', stepStartedAt: readAt, throttled: false, state: 'running' },
      ],
    },
    ...overrides,
  };
}

function memberState(): PoolState {
  const readAt = new Date().toISOString();
  return {
    machines: {
      profile: 'default',
      readAt,
      admin: false,
      holders: [
        { machine: 'ci-1', items: ['web#301', 'web#302'] },
        { machine: 'gcp-a', items: ['polyforge#286'] },
      ],
    },
    live: {
      profile: 'default',
      lens: 'ops',
      readAt,
      asOf: readAt,
      admin: false,
      staleAfter: 120,
      machines: [{ id: 'ci-1', ageSeconds: 20, stale: false }],
      jobs: [
        { wi: 'wi_1', slug: 'web#301', project: 'web', machine: 'ci-1', step: 'build', round: 1, harness: 'pi', model: 'glm-5.3', stepStartedAt: readAt, throttled: false, state: 'running' },
      ],
    },
  };
}

async function routePools(page: Page, state: PoolState) {
  const requests: PoolRequest[] = [];
  await page.route(/\/api\/dashboard\/(machines|live)(\?.*)?$/, async route => {
    const url = new URL(route.request().url());
    requests.push({ method: route.request().method(), path: url.pathname, params: Object.fromEntries(url.searchParams) });
    if (url.pathname === '/api/dashboard/machines') return route.fulfill({ json: state.machines });
    return route.fulfill({ json: state.live });
  });
  await page.route('**/api/settings/users', async route => {
    const request = route.request();
    const body = request.method() === 'POST' ? request.postDataJSON() : undefined;
    if (body?.action !== 'machine-remove') return route.fallback();
    requests.push({ method: 'POST', path: '/api/settings/users', params: {}, body });
    if (state.removal) return route.fulfill(state.removal);
    if (state.machines.admin) {
      state.machines = {
        ...state.machines,
        machines: state.machines.machines.filter(machine => machine.id !== body.machine),
      };
    }
    return route.fulfill({ json: { ok: true } });
  });
  return requests;
}

async function openPools(page: Page, state: PoolState, hub: 'team' | 'default' = 'team') {
  expect((await page.request.post('/__fixture/reset', {
    data: { settings: settingsCells([writer, admin]), projects: { cells: [writer, admin] } },
  })).ok()).toBe(true);
  await enter(page);
  const requests = await routePools(page, state);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  await aihubRow(page, hub).click();
  await settingsTab(page, '执行池').click();
  return requests;
}

test.use({ viewport: { width: 1280, height: 900 } });

test('admin sees machines, slots, running models, plain-text counts and model names, and jumps to 用户', async ({ page }, info) => {
  await openPools(page, adminState(), 'team');
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '用户', '高级', '执行池']);
  await expect(settingsTab(page, '执行池')).toHaveAttribute('aria-selected', 'true');

  const panel = settingsPage(page);
  await expect(panel).toContainText('5 台机器 · 失联 2 · 心跳超过 5 分钟 算失联 · 槽位 39/72 · 已暂停接活 1');
  const machines = panel.getByRole('table', { name: '机器', exact: true });
  await expect(machines.locator('tbody tr')).toHaveCount(5);
  await expect(machines.getByRole('row', { name: /^ci-1/ }).locator('td[data-label="槽位"]')).toHaveText('28/28 · 等待 2');
  await expect(machines.getByRole('row', { name: /^gcp-a/ }).locator('td[data-label="状态"]')).toHaveText('已暂停接活');
  await expect(machines.getByRole('row', { name: /^mac-test/ })).toContainText('失联 18 分钟');
  await expect(machines.getByRole('row', { name: /^dev-1/ }).locator('td[data-label="正在执行"]')).toHaveText('1 张');
  await expect(machines.locator('td[data-label="正在执行"] button')).toHaveCount(0);

  const models = panel.getByRole('region', { name: '现在在跑', exact: true });
  const modelTable = models.getByRole('table', { name: '现在在跑', exact: true });
  await expect(modelTable.locator('tbody tr')).toHaveCount(2);
  await expect(modelTable.getByRole('row', { name: /^Pi · glm-5\.3/ }).locator('td')).toHaveText(['2', '1']);
  await expect(modelTable.getByRole('row', { name: /^Claude Code · claude-opus-5-5/ }).locator('td')).toHaveText(['1', '0']);
  await expect(modelTable.locator('button')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('settings-pools-desktop.png') });

  await panel.getByRole('button', { name: /用户/ }).click();
  await expect(settingsTab(page, '用户')).toHaveAttribute('aria-selected', 'true');
});

test('admin removes a stale machine after confirmation; a refusal keeps it and shows the full reason', async ({ page }) => {
  const state = adminState();
  const requests = await openPools(page, state, 'team');
  const panel = settingsPage(page);
  const machines = panel.getByRole('table', { name: '机器', exact: true });
  const row = machines.getByRole('row', { name: /^old-box/ });

  await expect(machines.getByRole('button', { name: /^移除 / })).toHaveCount(2);
  await row.getByRole('button', { name: '移除 old-box', exact: true }).click();
  const asked = page.getByRole('dialog', { name: '移除 old-box？' });
  await expect(asked.locator('li')).toHaveText([
    '从执行池的列表和失联计数里去掉。',
    '它跑过的工单和历史都留着。',
    '它再上线，会自己回到列表。',
  ]);
  await asked.getByRole('button', { name: '取消', exact: true }).click();
  await expect(asked).toHaveCount(0);
  expect(requests.filter(call => call.method === 'POST')).toHaveLength(0);

  const readsBefore = requests.filter(call => call.path === '/api/dashboard/machines').length;
  await row.getByRole('button', { name: '移除 old-box', exact: true }).click();
  await asked.getByRole('button', { name: '移除', exact: true }).click();
  await expect(asked).toHaveCount(0);
  await expect.poll(() => requests.filter(call => call.path === '/api/dashboard/machines').length).toBe(readsBefore + 1);
  await expect(row).toHaveCount(0);
  await expect(panel).toContainText('4 台机器 · 失联 1');
  expect(requests.filter(call => call.method === 'POST').map(call => call.body)).toEqual([
    { action: 'machine-remove', profile: 'team', machine: 'old-box' },
  ]);

  const held = Array.from({ length: 40 }, (_, index) => `${'long-project-'.repeat(2)}p#${1000 + index}`).join('、');
  const error = `这台机器手上还有工单：${held}。先强制接管（在会话里让 AI 做），再来移除。`;
  state.removal = { status: 409, json: { ok: false, outcome: 'refused', code: 'CORE-409', error } };
  await machines.getByRole('row', { name: /^mac-test/ }).getByRole('button', { name: '移除 mac-test', exact: true }).click();
  const refused = page.getByRole('dialog', { name: '移除 mac-test？' });
  await refused.getByRole('button', { name: '移除', exact: true }).click();
  await expect(refused.getByRole('alert').locator('p')).toHaveText(error);
  await expect(refused.getByRole('button', { name: '取消', exact: true })).toBeInViewport({ ratio: 1 });
  await refused.getByRole('button', { name: '取消', exact: true }).click();
  await expect(machines.getByRole('row', { name: /^mac-test/ })).toBeVisible();

  const card = panel.locator('.pf-pools-table-card').first();
  const removeButton = machines.getByRole('button', { name: '移除 mac-test', exact: true });
  expect(await card.evaluate(element => element.scrollWidth - element.clientWidth)).toBeGreaterThan(0);
  const [inner, outer] = await Promise.all([removeButton, card].map(locator => locator.evaluate(element => element.getBoundingClientRect().right)));
  expect(inner).toBeLessThanOrEqual(outer + 1);
});

test('member sees holders with plain-text ticket slugs, no remove buttons, and plain-text running models', async ({ page }) => {
  await openPools(page, memberState(), 'default');
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '高级', '执行池']);
  const panel = settingsPage(page);
  await expect(panel.getByText('执行池、心跳与槽位仅 AIHub 管理员可见；这里列出正在执行你可见工单的机器。')).toBeVisible();
  const machines = panel.getByRole('table', { name: '机器', exact: true });
  await expect(machines.locator('tbody tr')).toHaveCount(2);
  await expect(machines.getByRole('row', { name: /^ci-1/ }).locator('td[data-label="正在执行"]')).toContainText('2 张');
  await expect(machines.getByRole('row', { name: /^ci-1/ }).locator('td[data-label="正在执行"]')).toContainText('web#301、web#302');
  await expect(machines.locator('button')).toHaveCount(0);

  const models = panel.getByRole('region', { name: '现在在跑', exact: true });
  await expect(models.getByRole('row', { name: /^Pi · glm-5\.3/ }).locator('td')).toHaveText(['1', '0']);
  await expect(models.locator('button')).toHaveCount(0);
});
