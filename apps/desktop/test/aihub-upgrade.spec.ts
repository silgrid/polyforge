// carries: apps/desktop/src/renderer/settings/AihubUpgrade.tsx, apps/desktop/src/renderer/settings/SshLoginPanel.tsx, packages/ui/src/hub/SettingsPolyforge.tsx, apps/desktop/src/shared/aihub-upgrade-copy.ts
// 「版本与升级」 of a shared AIHub shows only in the Mac app and only when the AIHub's key is an admin's. The main process is
// fake: the test itself changes the upgrade job (__aihubJob).
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fakeMacApp } from './fake-bridges.ts';
import { signIn } from './page-fixture.ts';
import { aihubRows, goToSettings, settingsDialog as settings, settingsTab, settingsTabs } from './settings-nav.ts';

type Call = [string, ...unknown[]];

const hub = 'https://hub.example.test';
const backup = 'aihub-backup-v0.3.0-dev.31-20261201T000000Z';
const admin = { profile: 'team', state: 'serving', server: `${hub}/`, me: 'usr_root', projects: [] };
const writer = { profile: 'default', state: 'serving', server: 'https://other.example.test', me: 'usr_me', projects: [] };
const office = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: 'https://office.example.com:8443', current: true, status: 'online' };
const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:aihubServerKey0123456789abcdefghijklmnopqr' };
const checked = { ok: true, arch: 'amd64', containers: [{ name: 'aihub', version: 'v0.3.0-dev.31' }], latest: { version: '0.3.0-rc.1' } };

const settingsCells = (cells: { profile: string; server: string }[]) => ({ cells: cells.map(({ profile, server }) => ({ id: profile,
  name: profile, state: 'serving', server, limit: 0, effectiveLimit: 8, workspaces: [] })) });
const section = (page: Page) => settings(page).getByRole('region', { name: '版本与升级', exact: true });
const dialog = (page: Page, name: string | RegExp) => page.getByRole('dialog', { name });
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __fakeCalls: Call[] }).__fakeCalls);
const named = async (page: Page, name: string) => (await calls(page)).filter(call => call[0] === name).map(call => call.slice(1));
const setResults = (page: Page, results: Record<string, unknown>) =>
  page.evaluate(next => { Object.assign((window as unknown as { __fakeResults: object }).__fakeResults, next); }, results);
const aihubJob = (page: Page, change: Record<string, unknown> | null) =>
  page.evaluate(value => (window as unknown as { __aihubJob: (change: unknown) => void }).__aihubJob(value), change);

/** The Mac app's bridges. */
async function fakeApp(page: Page, { hostTargets = {}, aihubTargets = {} }: {
  hostTargets?: Record<string, unknown>; aihubTargets?: Record<string, unknown>;
} = {}) {
  await fakeMacApp(page, [office], (_app, { hostTargets, aihubTargets }) => {
    const calls: unknown[][] = [];
    const results: Record<string, unknown> = {};
    Object.assign(window, { __fakeCalls: calls, __fakeResults: results });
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
    Object.assign(window, { __aihubJob: (change: Record<string, unknown> | null) => {
      job = change && { ...job, ...change };
      notify();
    } });
    const remoteInstall: Record<string, unknown> = {
      identity: async () => ({ publicKey: 'ssh-ed25519 AAAA polyforge-mac', fingerprint: 'SHA256:mac', appendCommand: 'echo key >> /root/.ssh/authorized_keys' }),
      targets: async () => { record('targets'); return hostTargets; },
      connect: async ({ attempt, ...input }: { attempt: string }) => { record('attempt', attempt); record('connect', input); return next('connect', { ok: true, session: 's-1', hostKey: {}, keyAdded: false }); },
      close: async (session: string) => { record('close', session); },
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
    };
    return { remoteInstall };
  }, { hostTargets, aihubTargets });
}

/** Opens 设置 › 连接 on the first of `cells`. */
async function openAihubs(page: Page, cells: { profile: string; server: string }[]) {
  expect((await page.request.post('/__fixture/reset', { data: { settings: settingsCells(cells), projects: { cells } } })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  await settingsTab(page, '高级').click();
  // The 用户 tab depends on who the key is, so that read has to be in first.
  await expect.poll(async () => ((await (await page.request.get('/__fixture/trace')).json()) as { pathname: string }[])
    .some(call => call.pathname === '/api/settings/users')).toBe(true);
}

const aihubRow = (page: Page, profile: string) => aihubRows(page).filter({ hasText: new RegExp(`^${profile}`) });

test.use({ viewport: { width: 1280, height: 900 } });

test('shown only in the Mac app, and only on an AIHub whose key is an admin\'s', async ({ page }) => {
  await fakeApp(page);
  await openAihubs(page, [writer, admin]);
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '高级']);
  await expect(settings(page).getByRole('heading', { name: /^default/, level: 2 })).toBeVisible();
  await expect(section(page)).toHaveCount(0);
  await aihubRow(page, 'team').click();
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '用户', '高级']);
  await expect(section(page)).toBeVisible();
  await expect(section(page).getByRole('note')).toHaveText('想在这台 Mac 上升级这个 AIHub，才需要设置 SSH 登录。平时使用不受影响。');
  await expect(section(page).getByRole('button', { name: '设置 SSH 登录…', exact: true })).toBeVisible();
  await expect(section(page).getByRole('button', { name: '检查', exact: true })).toHaveCount(0);
  await expect(section(page).getByRole('button', { name: '升级…', exact: true })).toHaveCount(0);
});

test('a browser shows no 「版本与升级」', async ({ page }) => {
  await openAihubs(page, [admin]);
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '用户', '高级']);
  await expect(section(page)).toHaveCount(0);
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
  await expect(login.getByRole('button', { name: '信任并继续', exact: true })).toBeDisabled();
  await login.getByRole('checkbox', { name: '我已核对，指纹一致' }).check();
  await login.getByRole('button', { name: '信任并继续', exact: true }).click();
  await expect(login).toHaveCount(0);
  expect(await named(page, 'connect')).toEqual([
    [{ host: 'hub.example.test', port: 2222, user: 'root', auth: { method: 'key' } }],
    [{ host: 'hub.example.test', port: 2222, user: 'root', auth: { method: 'key' }, trust: hostKey.fingerprint }],
  ]);
  expect(await named(page, 'saveAihubTarget')).toEqual([['s-7', hub]]);
  expect(await named(page, 'close')).toEqual([['s-7']]);
  await expect(section(page)).toContainText('root@hub.example.test:2222');
  await expect(section(page)).toContainText('当前版本 v0.3.0-dev.31');
  await expect(section(page)).toContainText('最新版本 0.3.0-rc.1');
  const versionRow = section(page).locator('.pf-set-row').filter({ hasText: /^版本/ });
  const versionText = await versionRow.innerText();
  expect(versionText.indexOf('当前版本 v0.3.0-dev.31')).toBeGreaterThanOrEqual(0);
  expect(versionText.indexOf('当前版本 v0.3.0-dev.31')).toBeLessThan(versionText.indexOf('最新版本 0.3.0-rc.1'));
  expect(await named(page, 'checkAihubUpgrade')).toEqual([[hub]]);
  await section(page).getByRole('button', { name: '忘记 SSH 登录', exact: true }).click();
  await expect(section(page).getByRole('button', { name: '设置 SSH 登录…', exact: true })).toBeVisible();
  expect(await named(page, 'forgetAihubTarget')).toEqual([[hub]]);
});

test('「取消」 while the SSH login is still connecting ends it and saves nothing', async ({ page }) => {
  await fakeApp(page);
  await openAihubs(page, [admin]);
  await page.evaluate(() => {
    const held = Promise.withResolvers<unknown>();
    Object.assign(window, { answerConnect: () => held.resolve({ ok: true, session: 's-late', hostKey: {}, keyAdded: false }) });
    Object.assign((window as unknown as { __fakeResults: object }).__fakeResults, { connect: held.promise });
  });
  await section(page).getByRole('button', { name: '设置 SSH 登录…', exact: true }).click();
  const login = dialog(page, '设置 AIHub 的 SSH 登录');
  await login.getByRole('button', { name: '登录并保存', exact: true }).click();
  await expect.poll(async () => (await named(page, 'connect')).length).toBe(1);
  const [[attempt]] = await named(page, 'attempt');
  await login.getByRole('button', { name: '取消', exact: true }).click();
  await expect(login).toHaveCount(0);
  await expect.poll(() => named(page, 'close')).toEqual([[attempt]]);
  await page.evaluate(() => (window as unknown as { answerConnect(): void }).answerConnect());
  await expect.poll(async () => (await named(page, 'close')).flat()).toContain('s-late');
  expect(await named(page, 'saveAihubTarget')).toEqual([]);
  await expect(section(page).getByRole('button', { name: '设置 SSH 登录…', exact: true })).toBeVisible();
});

test('a server that refuses the key says which line to add to it', async ({ page }, testInfo) => {
  await fakeApp(page);
  await openAihubs(page, [admin]);
  await setResults(page, { connect: [{ ok: false, code: 'auth-rejected', message: '服务器还没有这把 SSH 公钥（本应用）。' }] });
  await section(page).getByRole('button', { name: '设置 SSH 登录…', exact: true }).click();
  const login = dialog(page, '设置 AIHub 的 SSH 登录');
  await page.screenshot({ path: testInfo.outputPath('aihub-ssh-form.png') });
  await login.locator('input[name="sshHost"]').press('Enter');
  await expect(login.getByRole('alert')).toHaveText('服务器还没有这把 SSH 公钥（本应用）。');
  await expect(login).toContainText('在服务器上以 root 运行这条命令（普通账号可先 sudo -i）。');
  await expect(login.getByLabel('复制追加命令').last()).toHaveText('echo key >> /root/.ssh/authorized_keys');
  await page.screenshot({ path: testInfo.outputPath('aihub-ssh-refused.png') });
});

test('「升级…」: the drill runs by itself, its plan shows, the typed version confirms, the upgrade\'s outcome; no rollback button', async ({ page }, testInfo) => {
  await fakeApp(page, { aihubTargets: { [hub]: { host: 'hub.example.test', port: 22, user: 'root' } } });
  await openAihubs(page, [admin]);
  await setResults(page, { checkAihubUpgrade: [checked, { ...checked, containers: [{ name: 'aihub', version: 'v0.3.0-rc.1' }] }] });
  await expect(section(page)).toContainText('root@hub.example.test');
  await section(page).getByRole('button', { name: '检查', exact: true }).click();
  await expect(section(page)).toContainText('最新版本 0.3.0-rc.1');
  await section(page).getByRole('button', { name: '升级…', exact: true }).click();
  const upgrade = dialog(page, '升级 AIHub 到 0.3.0-rc.1');
  await expect(upgrade).toBeVisible();
  await expect.poll(() => named(page, 'startAihubUpgrade')).toEqual([[hub, { kind: 'drill', version: '0.3.0-rc.1' }]]);
  await expect(upgrade).toContainText('正在演习：只读检查，服务器上什么都不改。');
  await aihubJob(page, { phase: 'check', lines: ['== step 0: preflight =='] });
  await expect(upgrade.getByRole('status', { name: '正在检查' })).toBeVisible();
  await expect(upgrade.getByRole('log')).toHaveText('== step 0: preflight ==');
  await aihubJob(page, {
    phase: 'verify', finished: Date.now(),
    plan: [{ key: 'from', value: 'v0.3.0-dev.31' }, { key: 'to', value: 'v0.3.0-rc.1' }, { key: 'prune', value: backup }],
    result: { ok: true, kind: 'drill', version: '0.3.0-rc.1', previous: 'v0.3.0-dev.31',
      plan: [{ key: 'from', value: 'v0.3.0-dev.31' }, { key: 'to', value: 'v0.3.0-rc.1' }, { key: 'prune', value: backup }] },
  });
  await expect(upgrade).toContainText('演习通过。升级将会：');
  await expect(upgrade).toContainText(`会删掉的旧备份${backup}`);
  await expect(upgrade).toContainText('备份只留在服务器上；需要异地副本请改用命令行部署。');
  const start = upgrade.getByRole('button', { name: '升级', exact: true });
  await expect(start).toBeDisabled();
  const confirm = upgrade.getByLabel('输入 0.3.0-rc.1 确认升级');
  await confirm.fill('0.3.0-beta');
  await expect(start).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('aihub-upgrade-plan.png') });
  await confirm.fill('0.3.0-rc.1');
  await start.click();
  await expect.poll(() => named(page, 'startAihubUpgrade')).toEqual([[hub, { kind: 'drill', version: '0.3.0-rc.1' }],
    [hub, { kind: 'upgrade', version: '0.3.0-rc.1', confirmPrune: [backup] }]]);
  await expect(upgrade).toContainText('升级进行中。关掉这个窗口或退出应用都不会中断它，之后点「检查」可以接着看。');
  await aihubJob(page, { phase: 'switch', lines: ['== step 6: switch =='] });
  await expect(upgrade.getByRole('status', { name: '正在切换到新版本' })).toBeVisible();
  await expect(upgrade.getByRole('button', { name: /回退|回滚/ })).toHaveCount(0);
  // Closing the dialog does not stop the upgrade.
  await upgrade.getByRole('button', { name: '关闭', exact: true }).first().click();
  await expect(section(page)).toContainText('升级进行中（0.3.0-rc.1）。');
  await section(page).getByRole('button', { name: '查看进度', exact: true }).click();
  await aihubJob(page, { phase: 'verify', finished: Date.now(), result: { ok: true, kind: 'upgrade', version: '0.3.0-rc.1', previous: 'v0.3.0-dev.31', plan: [] } });
  const reopened = dialog(page, '升级 AIHub 到 0.3.0-rc.1');
  await expect(reopened).toContainText('已从 v0.3.0-dev.31 升级到 0.3.0-rc.1。');
  await page.screenshot({ path: testInfo.outputPath('aihub-upgrade-done.png') });
  await reopened.getByRole('button', { name: '关闭', exact: true }).first().click();
  expect(await named(page, 'dismissAihubUpgrade')).toEqual([[hub]]);
  await expect(section(page)).toContainText('当前版本 v0.3.0-rc.1');
  await expect(section(page)).toContainText('已是最新版本。');
  await expect(section(page).getByRole('button', { name: '升级…', exact: true })).toHaveCount(0);
});

test('a failed drill says why and offers it again; a rolled-back upgrade says so with the log; a run found on the server is followed', async ({ page }) => {
  await fakeApp(page, { aihubTargets: { [hub]: { host: 'hub.example.test', port: 22, user: 'root' } } });
  await openAihubs(page, [admin]);
  await setResults(page, { checkAihubUpgrade: [checked, { ...checked, run: { kind: 'upgrade', version: '0.3.0-rc.1', log: '/var/lib/x.log', state: 'running' } }] });
  await section(page).getByRole('button', { name: '检查', exact: true }).click();
  await section(page).getByRole('button', { name: '升级…', exact: true }).click();
  const upgrade = dialog(page, '升级 AIHub 到 0.3.0-rc.1');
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

  // An upgrade another app started (or this one before a restart).
  await section(page).getByRole('button', { name: '检查', exact: true }).click();
  await expect(section(page)).toContainText('服务器上有一次升级（0.3.0-rc.1）正在进行。');
  await expect(section(page).getByRole('button', { name: '升级…', exact: true })).toHaveCount(0);
  await section(page).getByRole('button', { name: '查看进度', exact: true }).click();
  await expect.poll(async () => (await named(page, 'startAihubUpgrade')).at(-1)).toEqual([hub, { kind: 'upgrade', version: '0.3.0-rc.1', follow: true }]);
  await expect(dialog(page, '升级 AIHub 到 0.3.0-rc.1')).toContainText('升级进行中。');
});
