// carries: apps/client/src/renderer/settings/AihubUpgrade.tsx, apps/client/src/renderer/settings/SettingsPolyforge.tsx, apps/client/src/shared/aihub-upgrade-copy.ts
// 「版本与升级」 on a shared AIHub's details page (polyforge#302), through a fake polyforgeClient.remoteInstall with the
// AIHub members: shown only in the Mac app and only for an AIHub whose key is an admin's; 「设置 SSH 登录…」 prefilled
// from a host's SSH login on the same server, the server's key trusted on a first login, the login saved by AIHub
// address; 「检查」, then 「升级…」: the drill runs by itself, its plan shows, the typed version confirms the upgrade, its
// outcome (no rollback button). The fake main process's job changes come from the test (__aihubJob).
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { aihubTabs, goToSettings, settingsDialog as settings } from './settings-nav.ts';

type Call = [string, ...unknown[]];

const hub = 'https://hub.example.test';
const backup = 'aihub-backup-v0.3.0-dev.31-20261201T000000Z';
const admin = { profile: 'team', state: 'serving', server: `${hub}/`, me: 'usr_root', projects: [] };
const writer = { profile: 'default', state: 'serving', server: 'https://other.example.test', me: 'usr_me', projects: [] };
const office = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: 'https://office.example.com:8443', current: true, status: 'online' };
const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:aihubServerKey0123456789abcdefghijklmnopqr' };
const checked = { ok: true, arch: 'amd64', containers: [{ name: 'aihub', version: 'v0.3.0-dev.31' }], latest: { version: '0.3.0-beta.1' } };

const settingsCells = (cells: { profile: string; server: string }[]) => ({ cells: cells.map(({ profile, server }) => ({ id: profile,
  name: profile, state: 'serving', server, limit: 0, effectiveLimit: 8, stepTimeout: null, stallWindow: null, workspaces: [] })) });
const section = (page: Page) => settings(page).getByRole('region', { name: '版本与升级', exact: true });
const dialog = (page: Page, name: string | RegExp) => page.getByRole('dialog', { name });
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __fakeCalls: Call[] }).__fakeCalls);
const named = async (page: Page, name: string) => (await calls(page)).filter(call => call[0] === name).map(call => call.slice(1));
const setResults = (page: Page, results: Record<string, unknown>) =>
  page.evaluate(next => { Object.assign((window as unknown as { __fakeResults: object }).__fakeResults, next); }, results);
/** The fake main process changes the AIHub's job (a notice follows). */
const aihubJob = (page: Page, change: Record<string, unknown> | null) =>
  page.evaluate(value => (window as unknown as { __aihubJob: (change: unknown) => void }).__aihubJob(value), change);

/** The Mac app's bridges: its host list and SSH install with the AIHub members (`aihub: false`: an app before beta.1). */
async function fakeApp(page: Page, { hostTargets = {}, aihubTargets = {}, aihub = true }: {
  hostTargets?: Record<string, unknown>; aihubTargets?: Record<string, unknown>; aihub?: boolean;
} = {}) {
  await page.addInitScript(({ office, hostTargets, aihubTargets, aihub }) => {
    const win = window as unknown as Record<string, unknown>;
    const calls: unknown[][] = [];
    const results: Record<string, unknown> = {};
    win.__fakeCalls = calls;
    win.__fakeResults = results;
    const record = (name: string, ...args: unknown[]) => { calls.push([name, ...args]); };
    const next = (name: string, fallback: unknown) => {
      const value = results[name];
      if (Array.isArray(value)) return value.length ? value.shift() : fallback;
      return value ?? fallback;
    };
    const saved: Record<string, unknown> = { ...aihubTargets };
    let job: Record<string, unknown> | null = null;
    const listeners = new Set<(aihub: string, job: unknown) => void>();
    const notify = () => { for (const listener of listeners) listener('https://hub.example.test', job); };
    win.__aihubJob = (change: Record<string, unknown> | null) => {
      job = change && { ...job, ...change };
      notify();
    };
    const remoteInstall: Record<string, unknown> = {
      identity: async () => ({ publicKey: 'ssh-ed25519 AAAA polyforge-mac', fingerprint: 'SHA256:mac', appendCommand: 'echo key >> /root/.ssh/authorized_keys' }),
      targets: async () => { record('targets'); return hostTargets; },
      connect: async (input: unknown) => { record('connect', input); return next('connect', { ok: true, session: 's-1', hostKey: {}, keyAdded: false }); },
      hosts: async () => ({ ok: false }), precheck: async () => ({ ok: false }), installDocker: async () => ({ ok: false }),
      connectExisting: async () => ({ ok: false }), startExisting: async () => ({ ok: false }), install: async () => ({ ok: false }),
      cancel: async () => {}, updateResources: async () => ({ ok: false }), onEvent: () => () => {},
      close: async (session: string) => { record('close', session); },
      ...(aihub && {
        aihubTargets: async () => { record('aihubTargets'); return { ...saved }; },
        saveAihubTarget: async (session: string, address: string) => {
          record('saveAihubTarget', session, address);
          const target = { host: 'hub.example.test', port: 2222, user: 'root' };
          saved['https://hub.example.test'] = target;
          return { ok: true, target };
        },
        forgetAihubTarget: async (address: string) => { record('forgetAihubTarget', address); delete saved['https://hub.example.test']; },
        checkAihubUpgrade: async (address: string) => { record('checkAihubUpgrade', address); return next('checkAihubUpgrade', { ok: false, code: 'remote-failed', message: '?' }); },
        startAihubUpgrade: async (address: string, input: Record<string, unknown>) => {
          record('startAihubUpgrade', address, input);
          if (job && !job.result) return { ok: true, job, attached: true };
          job = { aihub: address, kind: input.kind, version: input.version, phase: 'connect', lines: [], plan: [], started: Date.now() };
          notify();
          return { ok: true, job, attached: false };
        },
        aihubUpgradeJob: async (address: string) => { record('aihubUpgradeJob', address); return job; },
        dismissAihubUpgrade: async (address: string) => { record('dismissAihubUpgrade', address); if (job?.result) { job = null; notify(); } },
        onAihubUpgrade: (listener: (aihub: string, job: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      }),
    };
    win.polyforgeClient = {
      setThemeSource() {},
      workstations: {
        list: async () => [office], refresh: async () => [office], onChange: () => () => {}, generateKey: async () => 'k',
        test: async () => ({ ok: true }), add: async () => ({ ok: true }), open: async () => ({ ok: true }), update: async () => ({ ok: true }),
        remove: async () => ({ ok: true }), signInAgain: async () => ({ ok: true }), installerSource: async () => null,
      },
      remoteInstall,
    };
  }, { office, hostTargets, aihubTargets, aihub });
}

/** Signs in with the AIHubs `cells` and opens 设置 › 连接 on the first. */
async function openAihubs(page: Page, cells: { profile: string; server: string }[]) {
  expect((await page.request.post('/__fixture/reset', { data: { settings: settingsCells(cells), projects: { cells } } })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  // Who the key is on each AIHub has been read (the 用户 tab follows it).
  await expect.poll(async () => ((await (await page.request.get('/__fixture/trace')).json()) as { pathname: string }[])
    .some(call => call.pathname === '/api/settings/users')).toBe(true);
}

const aihubRow = (page: Page, profile: string) => settings(page).getByRole('navigation', { name: 'AIHub 列表', exact: true })
  .getByRole('button', { name: new RegExp(`^${profile}`) });

test.use({ viewport: { width: 1280, height: 900 } });

test('shown only in the Mac app with the AIHub members, and only on an AIHub whose key is an admin\'s', async ({ page }) => {
  await fakeApp(page);
  await openAihubs(page, [writer, admin]);
  await expect(aihubTabs(page).getByRole('tab')).toHaveText(['详情', '项目']);
  await expect(settings(page).getByRole('heading', { name: '连接', exact: true })).toBeVisible();
  await expect(section(page)).toHaveCount(0);
  await aihubRow(page, 'team').click();
  await expect(aihubTabs(page).getByRole('tab')).toHaveText(['详情', '项目', '用户']);
  await expect(section(page)).toBeVisible();
  await expect(section(page)).toContainText('这台 Mac 上还没有这台 AIHub 的 SSH 登录，检查和升级都要用它。');
  await expect(section(page).getByRole('button', { name: '设置 SSH 登录…', exact: true })).toBeVisible();
  await expect(section(page).getByRole('button', { name: '检查', exact: true })).toHaveCount(0);
  await expect(section(page).getByRole('button', { name: '升级…', exact: true })).toHaveCount(0);
});

test('an app before beta.1 (no AIHub members) and a browser show no 「版本与升级」', async ({ page, browser }) => {
  await fakeApp(page, { aihub: false });
  await openAihubs(page, [admin]);
  await expect(aihubTabs(page).getByRole('tab')).toHaveText(['详情', '项目', '用户']);
  await expect(section(page)).toHaveCount(0);
  const plain = await browser.newPage();
  try {
    await openAihubs(plain, [admin]);
    await expect(aihubTabs(plain).getByRole('tab')).toHaveText(['详情', '项目', '用户']);
    await expect(section(plain)).toHaveCount(0);
  } finally { await plain.close(); }
});

test('「设置 SSH 登录…」: a host\'s login on the same server fills it in, the server\'s key is trusted once, the login is saved by AIHub address', async ({ page }, testInfo) => {
  await fakeApp(page, { hostTargets: { [office.id]: { host: 'hub.example.test', port: 2222, user: 'root' } } });
  await openAihubs(page, [admin]);
  await setResults(page, {
    connect: [{ ok: false, code: 'host-unknown', message: '首次连接', hostKey }, { ok: true, session: 's-7', hostKey, keyAdded: false }],
    checkAihubUpgrade: [checked],
  });
  await section(page).getByRole('button', { name: '设置 SSH 登录…', exact: true }).click();
  const login = dialog(page, '设置 AIHub 的 SSH 登录');
  await expect(login).toContainText('用 root 登录 AIHub 所在的服务器 hub.example.test。');
  await expect(login).toContainText('已按同一台服务器上主机的 SSH 登录预填。');
  await expect(login).toContainText('默认取 AIHub 地址里的域名或 IP，可改。');
  await expect(login.locator('input[name="sshHost"]')).toHaveValue('hub.example.test');
  await expect(login.locator('input[name="sshPort"]')).toHaveValue('2222');
  await expect(login.locator('input[name="sshUser"]')).toHaveValue('root');
  await login.getByRole('button', { name: '登录并保存', exact: true }).click();
  await expect(login.getByRole('heading', { name: '首次连接 hub.example.test:2222' })).toBeVisible();
  await expect(login).toContainText(hostKey.fingerprint);
  await page.screenshot({ path: testInfo.outputPath('aihub-ssh-hostkey.png') });
  expect(await named(page, 'saveAihubTarget')).toEqual([]);
  await login.getByRole('button', { name: '信任并继续', exact: true }).click();
  await expect(login).toHaveCount(0);
  expect(await named(page, 'connect')).toEqual([
    [{ host: 'hub.example.test', port: 2222, user: 'root', auth: { method: 'key' } }],
    [{ host: 'hub.example.test', port: 2222, user: 'root', auth: { method: 'key' }, trust: hostKey.fingerprint }],
  ]);
  expect(await named(page, 'saveAihubTarget')).toEqual([['s-7', hub]]);
  expect(await named(page, 'close')).toEqual([['s-7']]);
  await expect(section(page)).toContainText('root@hub.example.test:2222');
  // Saved: the check runs at once.
  await expect(section(page)).toContainText('当前版本 v0.3.0-dev.31');
  await expect(section(page)).toContainText('最新版本 0.3.0-beta.1');
  expect(await named(page, 'checkAihubUpgrade')).toEqual([[hub]]);
  await section(page).getByRole('button', { name: '忘记 SSH 登录', exact: true }).click();
  await expect(section(page).getByRole('button', { name: '设置 SSH 登录…', exact: true })).toBeVisible();
  expect(await named(page, 'forgetAihubTarget')).toEqual([[hub]]);
});

test('「升级…」: the drill runs by itself, its plan shows, the typed version confirms, the upgrade\'s outcome; no rollback button', async ({ page }, testInfo) => {
  await fakeApp(page, { aihubTargets: { [hub]: { host: 'hub.example.test', port: 22, user: 'root' } } });
  await openAihubs(page, [admin]);
  await setResults(page, { checkAihubUpgrade: [checked, { ...checked, containers: [{ name: 'aihub', version: 'v0.3.0-beta.1' }] }] });
  await expect(section(page)).toContainText('root@hub.example.test');
  await section(page).getByRole('button', { name: '检查', exact: true }).click();
  await expect(section(page)).toContainText('最新版本 0.3.0-beta.1');
  await section(page).getByRole('button', { name: '升级…', exact: true }).click();
  const upgrade = dialog(page, '升级 AIHub 到 0.3.0-beta.1');
  await expect(upgrade).toBeVisible();
  // The drill starts by itself.
  await expect.poll(() => named(page, 'startAihubUpgrade')).toEqual([[hub, { kind: 'drill', version: '0.3.0-beta.1' }]]);
  await expect(upgrade).toContainText('正在演习：只读检查，服务器上什么都不改。');
  await aihubJob(page, { phase: 'check', lines: ['== step 0: preflight =='] });
  await expect(upgrade.getByRole('status', { name: '正在检查' })).toBeVisible();
  await expect(upgrade.getByRole('log')).toHaveText('== step 0: preflight ==');
  await aihubJob(page, {
    phase: 'verify', finished: Date.now(),
    plan: [{ key: 'from', value: 'v0.3.0-dev.31' }, { key: 'to', value: 'v0.3.0-beta.1' }, { key: 'prune', value: backup }],
    result: { ok: true, kind: 'drill', version: '0.3.0-beta.1', previous: 'v0.3.0-dev.31',
      plan: [{ key: 'from', value: 'v0.3.0-dev.31' }, { key: 'to', value: 'v0.3.0-beta.1' }, { key: 'prune', value: backup }] },
  });
  await expect(upgrade).toContainText('演习通过。升级将会：');
  await expect(upgrade).toContainText(`会删掉的旧备份${backup}`);
  await expect(upgrade).toContainText('备份只留在服务器上；需要异地副本请改用命令行部署。');
  const start = upgrade.getByRole('button', { name: '升级', exact: true });
  await expect(start).toBeDisabled();
  const confirm = upgrade.getByLabel('输入 0.3.0-beta.1 确认升级');
  await confirm.fill('0.3.0-beta');
  await expect(start).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('aihub-upgrade-plan.png') });
  await confirm.fill('0.3.0-beta.1');
  await start.click();
  await expect.poll(() => named(page, 'startAihubUpgrade')).toEqual([[hub, { kind: 'drill', version: '0.3.0-beta.1' }],
    [hub, { kind: 'upgrade', version: '0.3.0-beta.1', confirmPrune: [backup] }]]);
  await expect(upgrade).toContainText('升级进行中。关掉这个窗口或退出应用都不会中断它，之后点「检查」可以接着看。');
  await aihubJob(page, { phase: 'switch', lines: ['== step 6: switch =='] });
  await expect(upgrade.getByRole('status', { name: '正在切换到新版本' })).toBeVisible();
  await expect(upgrade.getByRole('button', { name: /回退|回滚/ })).toHaveCount(0);
  // Closing while it runs leaves it going: the row says so and reopens it.
  await upgrade.getByRole('button', { name: '关闭', exact: true }).first().click();
  await expect(section(page)).toContainText('升级进行中（0.3.0-beta.1）。');
  await section(page).getByRole('button', { name: '查看进度', exact: true }).click();
  await aihubJob(page, { phase: 'verify', finished: Date.now(), result: { ok: true, kind: 'upgrade', version: '0.3.0-beta.1', previous: 'v0.3.0-dev.31', plan: [] } });
  const reopened = dialog(page, '升级 AIHub 到 0.3.0-beta.1');
  await expect(reopened).toContainText('已从 v0.3.0-dev.31 升级到 0.3.0-beta.1。');
  await page.screenshot({ path: testInfo.outputPath('aihub-upgrade-done.png') });
  await reopened.getByRole('button', { name: '关闭', exact: true }).first().click();
  expect(await named(page, 'dismissAihubUpgrade')).toEqual([[hub]]);
  // Upgraded: checked again.
  await expect(section(page)).toContainText('当前版本 v0.3.0-beta.1');
  await expect(section(page)).toContainText('已是最新版本。');
  await expect(section(page).getByRole('button', { name: '升级…', exact: true })).toHaveCount(0);
});

test('a failed drill says why and offers it again; a rolled-back upgrade says so with the log; a run found on the server is followed', async ({ page }) => {
  await fakeApp(page, { aihubTargets: { [hub]: { host: 'hub.example.test', port: 22, user: 'root' } } });
  await openAihubs(page, [admin]);
  await setResults(page, { checkAihubUpgrade: [checked, { ...checked, run: { kind: 'upgrade', version: '0.3.0-beta.1', log: '/var/lib/x.log', state: 'running' } }] });
  await section(page).getByRole('button', { name: '检查', exact: true }).click();
  await section(page).getByRole('button', { name: '升级…', exact: true }).click();
  const upgrade = dialog(page, '升级 AIHub 到 0.3.0-beta.1');
  await expect.poll(async () => (await named(page, 'startAihubUpgrade')).length).toBe(1);
  await aihubJob(page, { finished: Date.now(), result: { ok: false, code: 'install-failed', message: '没有执行：the data volume is not mounted',
    detail: 'deploy: FAILED at step 0: the data volume is not mounted' } });
  await expect(upgrade.getByRole('alert')).toContainText('没有执行：the data volume is not mounted');
  await upgrade.getByRole('button', { name: '重新演习', exact: true }).click();
  await expect.poll(async () => (await named(page, 'startAihubUpgrade')).length).toBe(2);
  await aihubJob(page, { kind: 'upgrade', result: { ok: false, code: 'rolled-back', message: '新版本没有通过验证，已自动回到原来的版本。', detail: 'deploy: ROLLED_BACK' } });
  await expect(upgrade.getByRole('alert')).toContainText('新版本没有通过验证，已自动回到原来的版本。');
  await expect(upgrade.getByRole('button', { name: /回退|回滚/ })).toHaveCount(0);
  await upgrade.getByRole('button', { name: '关闭', exact: true }).first().click();
  expect(await named(page, 'dismissAihubUpgrade')).toEqual([[hub]]);

  // Another app (or this one before a restart) started an upgrade: 「检查」 finds it, 「查看进度」 follows it.
  await section(page).getByRole('button', { name: '检查', exact: true }).click();
  await expect(section(page)).toContainText('服务器上有一次升级（0.3.0-beta.1）正在进行。');
  await expect(section(page).getByRole('button', { name: '升级…', exact: true })).toHaveCount(0);
  await section(page).getByRole('button', { name: '查看进度', exact: true }).click();
  await expect.poll(async () => (await named(page, 'startAihubUpgrade')).at(-1)).toEqual([hub, { kind: 'upgrade', version: '0.3.0-beta.1', follow: true }]);
  await expect(dialog(page, '升级 AIHub 到 0.3.0-beta.1')).toContainText('升级进行中。');
});
