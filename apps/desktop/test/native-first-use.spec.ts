// carries: apps/desktop/src/launcher/**, apps/desktop/src/renderer/{App.tsx,settings/NativeRemoteDialog.tsx}
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { viteHarness } from './vite-harness.ts';

// The launcher wizard's fixture lives whole inside each test's addInitScript body (a closure or a function-valued
// argument would not survive the serialization): a nativeSetup stand-in whose SSH login trusts a fingerprint, and
// whose actions answer the four-step wizard at each moment of that test's own flow.

/** The end of ① for every test: the first 连接 answers with the unknown host key; verify it and trust. */
async function trustConnection(dialog: Locator) {
  await dialog.getByRole('checkbox', { name: '我已核对，指纹一致' }).check();
  await dialog.getByRole('button', { name: '信任并连接' }).click();
}

test('the wizard walks 连接 → 指纹 → 检查 → 安装 → 完成, renames in place and opens the host', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-dev.20261211.1';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' },
        { id: 'tools', status: 'pass', message: '安装工具齐全。' },
        { id: 'other-pf-daemon', status: 'warn', message: '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。' },
        { id: 'ports', status: 'pass', message: '将使用 8443、8444（AIHub 8420）。' }];
      // The host idles until the install starts; then two running polls and the commit.
      let started = false, polls = 0, startAttempts = 0, cancelStart: (() => void) | undefined, allowStart: (() => void) | undefined;
      let finishPrepare: (() => void) | undefined;
      const listeners = new Set<(event: unknown) => void>();
      const emit = (event: unknown) => { for (const listener of [...listeners]) listener(event); };
      Object.assign(window, { setupCalls: calls, finishPrepare: () => finishPrepare?.(),
        releaseCancelStart: () => cancelStart?.(), releaseStart: () => allowStart?.(),
        polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq8w0Yb3dGQh5cN0bYcVbqKXv3rU5o2mGvO8Q2c3pXy polyforge-mac-20261201',
            appendCommand: "mkdir -p /root/.ssh && printf '%s\\n' 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5' >> /root/.ssh/authorized_keys" }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
          },
          close: async (id: string) => { calls.push(id); },
          onCheckProgress: (listener: (event: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'check') return { ok: true, check: { checks: passChecks,
              versions: [{ version, source: { type: 'channel', channel: 'dev' } }], port: 8443 } };
            if (input.action === 'poll') return started ? (polls++ < 2
              ? { ok: true, progress: { status: 'running', op: { id: 'op_install', kind: 'install', to: version }, events: [
                { step: 'claim', ev: 'done', t: '2026-12-16T12:00:00Z' },
                { step: 'host-files', ev: 'start', t: '2026-12-16T12:00:05Z' }] } }
              : { ok: true, progress: { status: 'committed', op: { id: 'op_install', kind: 'install', to: version },
                events: [{ step: 'commit', ev: 'committed' }] } })
              : { ok: true, progress: null };
            if (input.action === 'start') {
              startAttempts++;
              if (startAttempts === 1) {
                await new Promise<void>(resolve => { cancelStart = resolve; });
                return { ok: false, code: 'cancelled', message: '已取消。' };
              }
              await new Promise<void>(resolve => { allowStart = resolve; });
              emit({ kind: 'prepare', step: 'recheck', state: 'running' });
              emit({ kind: 'prepare', step: 'recheck', state: 'done' });
              emit({ kind: 'prepare', step: 'download', state: 'running' });
              emit({ kind: 'prepare', step: 'download', state: 'done' });
              emit({ kind: 'prepare', step: 'verify', state: 'running' });
              emit({ kind: 'prepare', step: 'verify', state: 'done' });
              emit({ kind: 'prepare', step: 'unpack', state: 'running' });
              started = true;
              await new Promise<void>(resolve => { finishPrepare = resolve; });
              emit({ kind: 'prepare', step: 'unpack', state: 'done' });
              return { ok: true };
            }
            if (input.action === 'open') return { ok: true,
              opened: { origin: 'https://fixture.example.invalid:8443', version,
                cert: { fingerprint256: 'AA:BB:CC', validTo: '2028-02' } } };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await expect(dialog).toBeVisible();
    await dialog.locator('summary').click();
    await expect(dialog.locator('pre[aria-label="追加到 authorized_keys"]')).toContainText('/root/.ssh/authorized_keys');
    await expect(dialog.locator('pre[aria-label="追加到 authorized_keys"]')).toContainText('AAAAC3NzaC1lZDI1NTE5');
    await expect(dialog.getByRole('button', { name: '复制追加命令' })).toBeVisible();
    // ① 连接: the primary stays gray until the address parses, with the reason beside it.
    const connect = dialog.getByRole('button', { name: '登录服务器', exact: true });
    await expect(connect).toBeDisabled();
    await expect(dialog.getByText('请先填写有效的服务器地址和端口。')).toBeVisible();
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await connect.click();
    // ① 核对指纹: first contact only, the trust button works once the box is ticked.
    await expect(dialog.getByText('首次连接 fixture.example.invalid:22')).toBeVisible();
    const trust = dialog.getByRole('button', { name: '信任并连接' });
    await expect(trust).toBeDisabled();
    await dialog.getByRole('checkbox', { name: '我已核对，指纹一致' }).check();
    await trust.click();
    // ② 检查: the three-state rows, the external access pair and the version card, all on one screen.
    await expect(dialog.getByText('安装工具齐全。')).toBeVisible();
    await expect(dialog.getByText('这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。')).toBeVisible();
    await expect(dialog.getByLabel('对外地址')).toHaveValue('fixture.example.invalid');
    await expect(dialog.getByText('请先在云防火墙 / 安全组放行 TCP 8443 和 8444（8444 是网页预览）。')).toBeVisible();
    await expect(dialog.getByText('0.3.0-dev.20261211.1')).toBeVisible();
    await expect(dialog.getByText('开发版')).toBeVisible();
    await dialog.getByRole('button', { name: '安装', exact: true }).click();
    // The main process confirms first: before its first prepare event the check screen stays put.
    await expect(dialog.locator('.native-wizard-checks')).toBeVisible();
    await expect(dialog.locator('.native-wizard-prepare-steps')).toHaveCount(0);
    await page.evaluate(() => (Reflect.get(window, 'releaseCancelStart') as () => void)());
    await expect(dialog.locator('.native-wizard-checks')).toBeVisible();
    await expect(dialog.locator('.native-wizard-prepare-steps')).toHaveCount(0);
    const install = dialog.getByRole('button', { name: '安装', exact: true });
    await expect(install).toBeEnabled();
    await install.click();
    await expect(dialog.locator('.native-wizard-checks')).toBeVisible();
    await expect(dialog.locator('.native-wizard-prepare-steps')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-dev.20261211.1',
        address: 'fixture.example.invalid', port: 8443 } },
    ]);
    await page.evaluate(() => (Reflect.get(window, 'releaseStart') as () => void)());
    // ③ 安装 opens on the first prepare event, before preparation finishes: the four preparation rows replace the check list.
    await expect(dialog.locator('.workstation-dialog-steps [aria-current="step"]')).toContainText('安装');
    await expect(dialog.locator('.native-wizard-prepare-steps')).toBeVisible();
    for (const label of ['复核预检', '下载主机包', '校验', '解包']) await expect(dialog.getByText(label, { exact: true })).toBeVisible();
    await expect(dialog.locator('[data-prepare="recheck"]')).toHaveAttribute('data-state', 'done');
    await expect(dialog.locator('[data-prepare="verify"]')).toHaveAttribute('data-state', 'done');
    await expect(dialog.locator('[data-prepare="unpack"]')).toHaveAttribute('data-state', 'current');
    await expect(dialog.locator('.native-wizard-checks')).toHaveCount(0);
    await expect(dialog.getByText('安装工具齐全。')).toHaveCount(0);
    await page.evaluate(() => (Reflect.get(window, 'finishPrepare') as () => void)());
    // Then hostop's own step list takes over and the auto-poll commits into ④.
    await expect(dialog.getByText('正在安装 0.3.0-dev.20261211.1')).toBeVisible();
    await expect(dialog.getByText('传输主机文件')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '在后台继续' })).toBeEnabled();
    await expect(dialog.getByRole('button', { name: '取消安装' })).toBeDisabled();
    await expect(dialog.getByText('主机已装好')).toBeVisible({ timeout: 10000 });
    // ④ 完成: the name starts from the server address, so 打开主机 works at once; rename in place, open, and
    // the pinned certificate the reply carried. The step bar's finished stages show their marks.
    await expect(dialog.locator('.workstation-dialog-steps li').nth(0)).toHaveText('✓连接');
    await expect(dialog.getByLabel('名称')).toHaveValue('fixture.example.invalid');
    await expect(dialog.getByRole('button', { name: '打开主机' })).toBeEnabled();
    await dialog.getByLabel('名称').fill('Fixture Linux');
    // 管理主机 hands the wizard's session over: the manage window owns it and closes it once on close.
    await dialog.getByRole('button', { name: '管理主机' }).click();
    const manage = page.getByRole('dialog', { name: '管理 Fixture Linux' });
    await expect(manage).toBeVisible();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
      ['fixture-session', { action: 'check-uninstall' }]);
    const closes = () => page.evaluate(() => (Reflect.get(window, 'setupCalls') as unknown[])
      .filter(call => call === 'fixture-session').length);
    expect(await closes()).toBe(0);
    await manage.getByLabel('关闭').click();
    await expect(manage).toHaveCount(0);
    await expect.poll(closes).toBe(1);
    await expect(dialog.getByRole('button', { name: '登录服务器', exact: true })).toBeVisible();
    await dialog.getByLabel('关闭').click();
    await expect(dialog).toHaveCount(0);
    expect(await closes()).toBe(1);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('a failed check lists each fix, keeps 安装 gray with its reason, and grays incompatible versions', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-dev.20261211.1';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' },
        { id: 'tools', status: 'pass', message: '安装工具齐全。' },
        { id: 'other-pf-daemon', status: 'warn', message: '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。' },
        { id: 'ports', status: 'pass', message: '将使用 8443、8444（AIHub 8420）。' }];
      // The first check fails; a recheck passes and brings the version cards.
      let checks = 0;
      Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
          },
          close: async (id: string) => { calls.push(id); },
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'poll') return { ok: true, progress: null };
            if (input.action === 'check') return { ok: true, check: checks++ === 0
              ? { checks: [
                { id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' },
                { id: 'tools', status: 'fail', message: '请安装 curl、tar、sha256sum、setsid、nohup、flock 和 openssl。' },
                { id: 'legacy-units', status: 'fail', message: '发现旧的 systemd 单元，请先移除后重试。' },
                { id: 'ports', status: 'fail', message: '端口 8443 被 caddy 占用。' }], versions: [], port: 8443 }
              : { checks: passChecks, port: 8443, versions: [
                { version: '0.3.0-dev.20261211.1', source: { type: 'channel', channel: 'dev' },
                  incompatible: '低于本应用需要的最低主机版本 0.3.0-rc.5，暂不能安装' },
                { version, source: { type: 'channel', channel: 'dev' } },
                { version: '0.3.0-rc.6', source: { type: 'channel', channel: 'rc' } }] } };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    await expect(dialog.getByText('端口 8443 被 caddy 占用。')).toBeVisible();
    // A failed check names its fix, the bar marks ② red, and 安装 stays gray with the reason beside it.
    await expect(dialog.getByText('apt-get install -y curl tar coreutils util-linux openssl')).toBeVisible();
    const legacyFix = dialog.locator('pre[aria-label="发现旧的 systemd 单元，请先移除后重试。"]');
    expect(await legacyFix.textContent()).toBe([
      'systemctl disable --now polyforge-station.service polyforge-aihub.service polyforge-tailscale.service',
      'rm -f /etc/systemd/system/polyforge-station.service /etc/systemd/system/polyforge-aihub.service /etc/systemd/system/polyforge-tailscale.service /etc/sudoers.d/polyforge',
      'systemctl daemon-reload',
    ].join('\n'));
    await expect(dialog.locator('.workstation-dialog-steps li[data-error="true"]')).toHaveText(/检查/);
    // The stage that finished shows its ✓ mark, the failed one its !.
    await expect(dialog.locator('.workstation-dialog-steps li[data-state="done"]')).toHaveText('✓连接');
    await expect(dialog.locator('.workstation-dialog-steps li[data-error="true"] > span')).toHaveText('!');
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).toBeDisabled();
    await expect(dialog.getByText('检查未通过，无法安装。')).toBeVisible();
    // A recheck that passes brings the version cards: an incompatible candidate is grayed with its reason,
    // the rest stay selectable, and the sources are named.
    await dialog.getByRole('button', { name: '重新检查' }).click();
    await expect(dialog.getByRole('radio').nth(0)).toBeDisabled();
    await expect(dialog.getByText('低于本应用需要的最低主机版本 0.3.0-rc.5，暂不能安装')).toBeVisible();
    await expect(dialog.getByRole('radio').nth(1)).toBeEnabled();
    await expect(dialog.getByText('rc 频道')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).toBeEnabled();
    // A port outside 1024–65534 says so next to its field, and 安装 waits.
    await dialog.getByLabel('端口').fill('1');
    await expect(dialog.getByText('端口需为 1024–65534 之间的整数。')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).toBeDisabled();
    // An external address that is not a DNS name or an IPv4 literal grays 安装 with the reason beside it.
    await dialog.getByLabel('端口').fill('8443');
    await dialog.getByLabel('对外地址').fill('https://box.example');
    await expect(dialog.getByText('对外地址需为合法的域名或 IP。')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).toBeDisabled();
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('a failed install shows the engine line above the auto-opened log, and offers 重试', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-dev.20261211.1';
      const stationLog = 'pf daemon: refusing to start: default Cell (/var/lib/polyforge/station/config/config.toml)\n' +
        'station: engine down, retry in 30s';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' },
        { id: 'tools', status: 'pass', message: '安装工具齐全。' },
        { id: 'other-pf-daemon', status: 'warn', message: '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。' },
        { id: 'ports', status: 'pass', message: '将使用 8443、8444（AIHub 8420）。' }];
      // The host idles until the install starts; then one running poll, the failure, and the log for its card.
      let started = false, polls = 0;
      Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
          },
          close: async (id: string) => { calls.push(id); },
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'poll') return started ? (polls++ < 1
              ? { ok: true, progress: { status: 'running', op: { id: 'op_install', kind: 'install', to: version }, events: [
                { step: 'claim', ev: 'done', t: '2026-12-16T12:00:00Z' },
                { step: 'verify', ev: 'start', t: '2026-12-16T12:00:40Z' }] } }
              : { ok: true, progress: { status: 'failed', op: { id: 'op_install', kind: 'install', to: version },
                reason: '主机引擎没有启动，安装已回退', events: [
                  { step: 'verify', ev: 'fail', code: 'hostop-readiness-timeout', t: '2026-12-16T12:00:40Z' }] } })
              : { ok: true, progress: null };
            if (input.action === 'check') return { ok: true, check: { checks: passChecks,
              versions: [{ version, source: { type: 'channel', channel: 'dev' } }], port: 8443 } };
            if (input.action === 'station-log') return { ok: true, stationLog };
            if (input.action === 'start') { started = true; return { ok: true }; }
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    // ② 检查 passes and the install starts; the polls that follow bring the running op, then its failure.
    await expect(dialog.getByText('安装工具齐全。')).toBeVisible();
    await dialog.getByRole('button', { name: '安装', exact: true }).click();
    // The failure card carries its own verdict, the engine's line above the auto-opened log.
    await expect(dialog.getByText('主机引擎没有启动，安装已回退')).toBeVisible({ timeout: 10000 });
    await expect(dialog.getByText('引擎拒绝启动，原因：')).toBeVisible();
    await expect(dialog.locator('.native-wizard-quote'))
      .toHaveText('pf daemon: refusing to start: default Cell (/var/lib/polyforge/station/config/config.toml)');
    await expect(dialog.getByText('主机日志（最后 20 行）：')).toBeVisible();
    await expect(dialog.getByText(/retry in 30s/)).toBeVisible();
    await dialog.getByRole('button', { name: '复制诊断信息' }).click();
    await dialog.getByRole('button', { name: '重试' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-dev.20261211.1',
        address: 'fixture.example.invalid', port: 8443 } },
    ]);
    await dialog.getByRole('button', { name: '返回检查' }).click();
    await expect.poll(() => page.evaluate(() => (Reflect.get(window, 'setupCalls') as [string, { action?: string; port?: number; run?: string }][])
      .some(entry => Array.isArray(entry) && entry[1]?.action === 'check' && entry[1]?.port === 8443
        && /^[a-f0-9]{32}$/.test(entry[1]?.run ?? '')))).toBe(true);
    // The failed record is dropped: ② with its fresh preflight, no retry card left.
    await expect(dialog.getByText('安装工具齐全。')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '重试' })).toHaveCount(0);
    await dialog.getByRole('button', { name: '安装', exact: true }).click();
    await expect(dialog.getByText('主机引擎没有启动，安装已回退')).toBeVisible({ timeout: 10000 });
    // The failure card hands the session to the manage window; closing manage ends it and returns to ①.
    await dialog.getByRole('button', { name: '管理主机' }).click();
    const manage = page.getByRole('dialog', { name: '管理 fixture.example.invalid' });
    await expect(manage).toBeVisible();
    await manage.getByLabel('关闭').click();
    await expect(manage).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '登录服务器', exact: true })).toBeVisible();
    const closes = await page.evaluate(() => (Reflect.get(window, 'setupCalls') as unknown[])
      .filter(call => call === 'fixture-session').length);
    expect(closes).toBe(1);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('a busy host shows the other client\'s operation and ends it only on request', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
          },
          close: async (id: string) => { calls.push(id); },
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'poll') return { ok: true, progress: { status: 'blocked', events: [], busy: {
              kind: 'upgrade', client: '另一台电脑的桌面客户端', startedAt: '12-15 10:33', step: 'start',
              phase: 'running', to: '0.3.0-rc.6', id: 'op_fixture', attempt: 1, pid: 4242,
              events: [{ step: 'start', ev: 'start', t: '2026-12-16T12:00:00Z' }] } } };
            if (input.action === 'request') return { ok: true, requested: true };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    await expect(dialog.getByText('主机上有一项操作正在进行')).toBeVisible();
    await expect(dialog.getByText('升级 0.3.0-rc.6')).toBeVisible();
    await expect(dialog.getByText('另一台电脑的桌面客户端')).toBeVisible();
    await expect(dialog.getByText('12-15 10:33 · 启动主机')).toBeVisible();
    // A busy card stops the auto-poll; the manual 查询操作进度 button is offered instead.
    await expect(dialog.getByRole('button', { name: '查询操作进度' })).toBeVisible();
    // 查看它的进度 unfolds the foreign operation's own steps.
    await dialog.getByRole('button', { name: '查看它的进度' }).click();
    await expect(dialog.locator('.workstation-dialog-install-steps')).toBeVisible();
    await dialog.getByRole('button', { name: '结束这个操作' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'request', request: 'cancel', target: { id: 'op_fixture', attempt: 1 },
        other: { kind: 'upgrade', client: '另一台电脑的桌面客户端' } },
    ]);
    await expect(dialog.getByText('主机已记录请求；处理结果以操作进度为准。')).toBeVisible();
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('a stuck interruption offers cleanup and abandon, never 续跑', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-dev.20261211.1';
      Object.assign(window, { polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => input.trust === hostKey.fingerprint
            ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
            : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' },
          close: async () => {},
          action: async (_id: string, input: { action: string }) => {
            if (input.action === 'poll') return { ok: true, progress: { status: 'blocked', interrupted: true, events: [
              { step: 'select', ev: 'failed', t: '2026-12-16T12:00:00Z', attempt: 1 }],
              busy: { kind: 'install', client: '桌面客户端', startedAt: '2026-12-16 12:00', step: 'select', phase: 'stuck',
                to: version, release: version, id: 'op_stuck', attempt: 1, pid: 99, events: [] } } };
            if (input.action === 'check') return { ok: true, check: {
              checks: [{ id: 'linux', status: 'pass', message: 'Linux x86_64 已支持。' }],
              versions: [{ version, source: { type: 'channel', channel: 'dev' } }], port: 8443 } };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    await expect(dialog.getByText('上次操作中断（旧版本，不能续跑）')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '续跑' })).toHaveCount(0);
    await expect(dialog.getByText(/host-op\.stale-op_stuck\.json/)).toBeVisible();
    await expect(dialog.getByRole('button', { name: '我已清理，重新检查' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '放弃这条记录' })).toBeVisible();
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('an interrupted operation checks the version neutrally before offering the old cleanup and the recheck', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-dev.20261211.1';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' },
        { id: 'tools', status: 'pass', message: '安装工具齐全。' },
        { id: 'other-pf-daemon', status: 'warn', message: '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。' },
        { id: 'ports', status: 'pass', message: '将使用 8443、8444（AIHub 8420）。' }];
      let releaseCheck: (() => void) | undefined, delayed = true;
      Object.assign(window, { setupCalls: calls, releaseCheck: () => releaseCheck?.(),
        polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
          },
          close: async (id: string) => { calls.push(id); },
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'poll') return { ok: true, progress: { status: 'blocked', interrupted: true,
              events: [], busy: { kind: 'install', client: '旧版本的桌面客户端', startedAt: '12-15 10:33',
                step: 'select', phase: 'stuck', to: '0.3.0-dev.20261215.1', id: 'op_stale',
                attempt: 1, pid: 99, events: [] } } };
            if (input.action === 'check') {
              if (delayed) { delayed = false; await new Promise<void>(resolve => { releaseCheck = resolve; }); }
              return { ok: true, check: { checks: passChecks, versions: [{ version, source: { type: 'channel', channel: 'dev' } }], port: 8443 } };
            }
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    // While the preflight is pending the card is neutral: no old-version verdict and no move-away command.
    await expect(dialog.getByText('上次操作中断，正在确认版本…')).toBeVisible();
    await expect(dialog.getByText('上次操作中断（旧版本，不能续跑）')).toHaveCount(0);
    await expect(dialog.getByText(/host-op\.stale-op_stale\.json/)).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '我已清理，重新检查' })).toHaveCount(0);
    await page.evaluate(() => (Reflect.get(window, 'releaseCheck') as () => void)());
    await expect(dialog.getByText('上次操作中断（旧版本，不能续跑）')).toBeVisible();
    await expect(dialog.getByText('这是旧版本安装留下的未完成记录，不能续跑；把记录挪开后可重新安装。')).toBeVisible();
    await expect(dialog.getByText(/host-op\.stale-op_stale\.json/)).toBeVisible();
    await expect(dialog.getByRole('button', { name: '放弃这条记录' })).toBeVisible();
    // Cleaning rechecks only after clearing the client's own saved intent, then returns to ②.
    await dialog.getByRole('button', { name: '我已清理，重新检查' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
      ['fixture-session', { action: 'abandon' }]);
    await expect(dialog.getByText('安装工具齐全。')).toBeVisible();
    await expect(dialog.getByText('上次操作中断（旧版本，不能续跑）')).toHaveCount(0);
    const tail = await page.evaluate(() => (Reflect.get(window, 'setupCalls') as [string, { action?: string }][])
      .slice(-2).map(entry => Array.isArray(entry) ? entry[1]?.action : entry));
    expect(tail).toEqual(['abandon', 'check']);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('an interrupted card can abandon its saved record and return to the checks screen', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-dev.20261211.1';
      const passChecks = [{ id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' }];
      let abandoned = false, failCheck = true;
      Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
          },
          close: async (id: string) => { calls.push(id); },
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'poll') return { ok: true, progress: abandoned ? null : { status: 'blocked', interrupted: true,
              events: [], busy: { kind: 'install', client: '旧版本的桌面客户端', startedAt: '12-15 10:33',
                step: 'select', phase: 'stuck', to: '0.3.0-dev.20261215.1', id: 'op_stale',
                attempt: 1, pid: 99, events: [] } } };
            if (input.action === 'check') {
              if (failCheck) { failCheck = false; return { ok: false, code: 'remote-failed', message: '检查失败' }; }
              return { ok: true, check: { checks: passChecks, versions: [{ version, source: { type: 'channel', channel: 'dev' } }], port: 8443 } };
            }
            if (input.action === 'abandon') { abandoned = true; return { ok: true }; }
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    // A failed preflight leaves the card neutral with no old-version cleanup command; abandon still works.
    await expect(dialog.getByText('上次操作中断，正在确认版本…')).toBeVisible();
    await expect(dialog.getByText('上次操作中断（旧版本，不能续跑）')).toHaveCount(0);
    await expect(dialog.getByText(/host-op\.stale-op_stale\.json/)).toHaveCount(0);
    await dialog.getByRole('button', { name: '放弃这条记录' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
      ['fixture-session', { action: 'abandon' }]);
    await expect(dialog.getByText('Linux amd64 已支持。')).toBeVisible();
    await expect(dialog.getByText('上次操作中断，正在确认版本…')).toHaveCount(0);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('an ordinary account sees no sudo password field and runs legacy unit cleanup with sudo', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-dev.20261211.1';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' },
        { id: 'tools', status: 'pass', message: '安装工具齐全。' },
        { id: 'legacy-units', status: 'pass', message: '没有旧的 systemd 单元。' },
        { id: 'ports', status: 'pass', message: '将使用 8443、8444（AIHub 8420）。' }];
      let checks = 0;
      Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
          },
          close: async (id: string) => { calls.push(id); },
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'check') return { ok: true, check: checks++ === 0
              ? { checks: [{ id: 'legacy-units', status: 'fail', message: '发现旧的 systemd 单元，请先移除后重试。' }],
                versions: [], port: 8443 }
              : { checks: passChecks, versions: [{ version, source: { type: 'channel', channel: 'dev' } }], port: 8443 } };
            if (input.action === 'poll') return { ok: true, progress: null };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('登录账户').fill('installer');
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    await expect(dialog.getByText('发现旧的 systemd 单元，请先移除后重试。')).toBeVisible();
    const legacyFix = dialog.locator('pre[aria-label="发现旧的 systemd 单元，请先移除后重试。"]');
    await expect(legacyFix).toContainText(
      'sudo systemctl disable --now polyforge-station.service polyforge-aihub.service polyforge-tailscale.service');
    await expect(legacyFix).toContainText(
      'sudo rm -f /etc/systemd/system/polyforge-station.service /etc/systemd/system/polyforge-aihub.service /etc/systemd/system/polyforge-tailscale.service /etc/sudoers.d/polyforge');
    await expect(dialog.getByLabel(/sudo 密码/)).toHaveCount(0);
    await dialog.getByRole('button', { name: '重新检查' }).click();
    await expect(dialog.getByText('安装工具齐全。')).toBeVisible();
    await dialog.getByRole('button', { name: '安装', exact: true }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-dev.20261211.1',
        address: 'fixture.example.invalid', port: 8443 } },
    ]);
    await expect(dialog.getByLabel(/sudo 密码/)).toHaveCount(0);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('an earlier visit\'s finished uninstall does not pass for a finished install: the wizard stays in ②', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-dev.20261211.1';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' },
        { id: 'tools', status: 'pass', message: '安装工具齐全。' },
        { id: 'other-pf-daemon', status: 'warn', message: '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。' },
        { id: 'ports', status: 'pass', message: '将使用 8443、8444（AIHub 8420）。' }];
      Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
          },
          close: async (id: string) => { calls.push(id); },
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            // The record the manage window's uninstall left behind, still saved on the host.
            if (input.action === 'poll') return { ok: true, progress: { status: 'committed',
              op: { id: 'op_old', kind: 'uninstall' }, events: [{ step: 'uninstall-commit', ev: 'committed' }] } };
            if (input.action === 'check') return { ok: true, check: { checks: passChecks,
              versions: [{ version, source: { type: 'channel', channel: 'dev' } }], port: 8443 } };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await page.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    // The finished uninstall never opens ④ and holds no failure card: the fresh preflight owns ②.
    await expect(dialog.getByText('安装工具齐全。')).toBeVisible();
    await expect(dialog.getByText('主机已装好')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '重试' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).toBeEnabled();
    // 重新检查 keeps ②: the stale record is dropped, not re-adopted.
    await dialog.getByRole('button', { name: '重新检查' }).click();
    await expect(dialog.getByText('安装工具齐全。')).toBeVisible();
    await expect(dialog.getByText('主机已装好')).toHaveCount(0);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('an install adopted on reconnecting retries with the record\'s version, not an empty one', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-dev.20261211.1';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' },
        { id: 'tools', status: 'pass', message: '安装工具齐全。' },
        { id: 'other-pf-daemon', status: 'warn', message: '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。' },
        { id: 'ports', status: 'pass', message: '将使用 8443、8444（AIHub 8420）。' }];
      // This visit adopts an install a closed window left running; its first poll is still under way, the next failed.
      let polls = 0;
      Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
          },
          close: async (id: string) => { calls.push(id); },
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'poll') return polls++ === 0
              ? { ok: true, progress: { status: 'running', op: { id: 'op_adopt', kind: 'install', to: version }, events: [
                { step: 'host-files', ev: 'start', t: '2026-12-16T12:00:05Z' }] } }
              : { ok: true, progress: { status: 'failed', op: { id: 'op_adopt', kind: 'install', to: version },
                reason: '主机引擎没有启动，安装已回退', events: [
                  { step: 'verify', ev: 'fail', code: 'hostop-readiness-timeout', t: '2026-12-16T12:00:40Z' }] } };
            if (input.action === 'station-log') return { ok: true, stationLog: '' };
            if (input.action === 'check') return { ok: true, check: { checks: passChecks,
              versions: [{ version, source: { type: 'channel', channel: 'dev' } }], port: 8443 } };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await page.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    // The adopted install shows the record's own version (no preflight ran to choose one).
    await expect(dialog.getByText('正在安装 0.3.0-dev.20261211.1')).toBeVisible();
    // Its failure keeps the retry card, and the retry names the same version — not an empty string.
    await expect(dialog.getByText('主机引擎没有启动，安装已回退')).toBeVisible({ timeout: 10000 });
    await dialog.getByRole('button', { name: '重试' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-dev.20261211.1',
        address: 'fixture.example.invalid', port: 8443 } },
    ]);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('a stuck install offers 强制继续 and a manual 查询操作进度 once the auto-poll stops', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-dev.20261211.1';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' },
        { id: 'tools', status: 'pass', message: '安装工具齐全。' },
        { id: 'other-pf-daemon', status: 'warn', message: '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。' },
        { id: 'ports', status: 'pass', message: '将使用 8443、8444（AIHub 8420）。' }];
      // The install stops on the host's busy wait: stuck, but still accepting its own requests.
      let started = false;
      Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
          },
          close: async (id: string) => { calls.push(id); },
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'poll') return started ? { ok: true, progress: { status: 'stuck',
              reason: '等待主机空闲超时', op: { id: 'op_install', kind: 'install', to: version },
              requestTarget: { id: 'op_install', attempt: 1 },
              events: [{ step: 'claim', ev: 'done', t: '2026-12-16T12:00:00Z' },
                { step: 'pause', ev: 'wait', t: '2026-12-16T12:01:00Z' }] } } : { ok: true, progress: null };
            if (input.action === 'check') return { ok: true, check: { checks: passChecks,
              versions: [{ version, source: { type: 'channel', channel: 'dev' } }], port: 8443 } };
            if (input.action === 'request') return { ok: true, requested: true };
            if (input.action === 'start') { started = true; return { ok: true }; }
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await page.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    await dialog.getByRole('button', { name: '安装', exact: true }).click();
    // The stuck operation keeps ③ with its reason; the auto-poll stopped, so the manual one offers itself.
    await expect(dialog.getByText('等待主机空闲超时')).toBeVisible({ timeout: 10000 });
    const polls = () => page.evaluate(() =>
      (Reflect.get(window, 'setupCalls') as [string, { action?: string }][])
        .filter(entry => Array.isArray(entry) && entry[1]?.action === 'poll').length);
    // 强制继续 goes to the operation's own target; the outcome arrives with the poll that follows.
    await dialog.getByRole('button', { name: '强制继续' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
      ['fixture-session', { action: 'request', request: 'force', target: { id: 'op_install', attempt: 1 } }]);
    await expect(dialog.getByText('主机已记录请求；处理结果以操作进度为准。')).toBeVisible();
    // 查询操作进度 polls once more by hand.
    const before = await polls();
    await dialog.getByRole('button', { name: '查询操作进度' }).click();
    await expect.poll(polls).toBeGreaterThan(before);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('the launcher\'s local row offers 安装, 启动 and 打开 by its phase', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'launcher-local-row-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      Object.assign(window, { launcherCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onStatus: noop, onQuit: noop, onLocalOp: noop, forceQuit: async () => ({ ok: true }),
        onWorkstations: (listener: (rows: object[]) => void) => { Object.assign(window, { pushRows: listener }); },
        workstations: async () => Reflect.get(window, 'rows') ?? [],
        openWorkstation: async (id: string) => { calls.push(['open', id]); return { ok: true }; },
        addWorkstation: async () => ({ ok: true }),
        localAction: async (action: string) => { calls.push(['local', action]); return { ok: true }; },
        removeWorkstation: async (id: string) => { calls.push(['remove', id]); return { ok: true }; },
        nativeSetup: { identity: async () => ({}), connect: async () => ({ ok: true }), action: async () => ({ ok: true }), close: async () => {} },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    const push = (row: object) =>
      page.evaluate(r => { (Reflect.get(window, 'pushRows') as (rows: object[]) => void)([r]); }, row);
    const localRow = (phase: string) =>
      ({ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', status: 'offline', localPhase: phase });
    const calls = () => page.evaluate(() => Reflect.get(window, 'launcherCalls'));
    // Not installed: the row offers the menu bar item's own install.
    await push(localRow('absent'));
    const install = page.getByRole('button', { name: '安装', exact: true });
    await expect(install).toBeVisible();
    await install.click();
    await expect.poll(calls).toContainEqual(['local', 'install']);
    // Installed but stopped: the row offers the supervisor's start.
    await push(localRow('stopped'));
    const start = page.getByRole('button', { name: '启动', exact: true });
    await expect(start).toBeVisible();
    await start.click();
    await expect.poll(calls).toContainEqual(['local', 'start']);
    // Running: the row opens the host like any other.
    await push(localRow('running'));
    const open = page.getByRole('button', { name: '打开', exact: true });
    await expect(open).toBeVisible();
    await open.click();
    await expect.poll(calls).toContainEqual(['open', 'local']);
    expect(await calls()).toEqual([['local', 'install'], ['local', 'start'], ['open', 'local']]);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('the local row shows the download and the install progress, offers 重试 after a failure, and never opens the host by itself', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'launcher-local-op-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      Object.assign(window, { launcherCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onStatus: noop, onQuit: noop, forceQuit: async () => ({ ok: true }),
        onWorkstations: (listener: (rows: object[]) => void) => { Object.assign(window, { pushRows: listener }); },
        onLocalOp: (listener: (view: object | null) => void) => { Object.assign(window, { pushOp: listener }); },
        workstations: async () => Reflect.get(window, 'rows') ?? [],
        openWorkstation: async (id: string) => { calls.push(['open', id]); return { ok: true }; },
        addWorkstation: async () => ({ ok: true }),
        localAction: async (action: string) => { calls.push(['local', action]); return { ok: true }; },
        removeWorkstation: async (id: string) => { calls.push(['remove', id]); return { ok: true }; },
        nativeSetup: { identity: async () => ({}), connect: async () => ({ ok: true }), action: async () => ({ ok: true }), close: async () => {} },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    const push = (row: object) =>
      page.evaluate(r => { (Reflect.get(window, 'pushRows') as (rows: object[]) => void)([r]); }, row);
    const pushOp = (view: object | null) =>
      page.evaluate(v => { (Reflect.get(window, 'pushOp') as ((v: object | null) => void))(v); }, view);
    const localRow = (phase: string) =>
      ({ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', status: 'offline', localPhase: phase });
    const calls = () => page.evaluate(() => Reflect.get(window, 'launcherCalls'));
    const progress = page.locator('#local-op-line');
    // The package download, before the operation's own steps: the bytes so far, out of the total, and 安装 cannot re-click.
    await push(localRow('absent'));
    await pushOp({ kind: 'install', startedAt: new Date().toISOString(), download: { received: 2_097_152, total: 10_485_760 } });
    await expect(page.getByRole('button', { name: '安装', exact: true })).toBeDisabled();
    await expect(progress).toHaveText('正在下载主机包（2.0 MB / 10.0 MB）');
    // Without a total the line names the bytes arrived so far.
    await pushOp({ kind: 'install', startedAt: new Date().toISOString(), download: { received: 512 } });
    await expect(progress).toHaveText('正在下载主机包（512 B）');
    // An install under way: the line under the row names the step in Chinese with the time, and 安装 cannot re-click.
    await pushOp({ kind: 'install', startedAt: new Date().toISOString(), step: 'host-files' });
    await expect(page.getByRole('button', { name: '安装', exact: true })).toBeDisabled();
    await expect(progress).toHaveText(/传输主机文件，已用 \d+ ?[分秒]/);
    // Committed: the row says so, but opening the host is the main process's own step — the page never opens it.
    await pushOp({ kind: 'install', startedAt: new Date().toISOString(), step: 'commit', done: 'committed' });
    await expect(progress).toHaveText('已完成。');
    await pushOp({ kind: 'install', startedAt: new Date().toISOString(), step: 'commit', done: 'committed' });
    await expect(progress).toHaveText('已完成。');
    // A failure names the reason and offers 重试, which runs the same install again.
    await pushOp({ kind: 'install', startedAt: new Date().toISOString(), step: 'verify', done: 'failed', code: 'hostop-readiness-timeout' });
    await expect(progress).toHaveText('没有完成：主机启动后迟迟没有就绪');
    await page.getByRole('button', { name: '重试' }).click();
    await expect.poll(calls).toContainEqual(['local', 'install']);
    expect(await calls()).toEqual([['local', 'install']]);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('a saved tailnet row says it needs migrating and offers only its removal', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'launcher-legacy-row-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const local = { id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', status: 'online', localPhase: 'running' };
      const legacy = { id: 'r-0123456789abcdef', local: false, name: '旧容器主机', origin: 'https://box.tail1234.ts.net', status: 'unchecked', legacy: true };
      Object.assign(window, { launcherCalls: calls, rows: [local, legacy], polyforgeLauncher: {
        dark: false, onTheme: noop, onStatus: noop, onQuit: noop, onLocalOp: noop, forceQuit: async () => ({ ok: true }),
        onWorkstations: (listener: (rows: object[]) => void) => { Object.assign(window, { pushRows: listener }); },
        workstations: async () => Reflect.get(window, 'rows'),
        openWorkstation: async (id: string) => { calls.push(['open', id]); return { ok: true }; },
        addWorkstation: async () => ({ ok: true }),
        localAction: async (action: string) => { calls.push(['local', action]); return { ok: true }; },
        removeWorkstation: async (id: string) => {
          calls.push(['remove', id]);
          Object.assign(window, { rows: [local] });
          (Reflect.get(window, 'pushRows') as ((rows: object[]) => void) | undefined)?.([local]);
          return { ok: true };
        },
        nativeSetup: { identity: async () => ({}), connect: async () => ({ ok: true }), action: async () => ({ ok: true }), close: async () => {} },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await expect(page.getByText('旧版主机，需要迁移')).toBeVisible();
    // The name cannot open the host; only the entry itself can be removed.
    await expect(page.getByRole('button', { name: '旧容器主机', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: '删除此条目' }).click();
    await expect(page.getByText('旧版主机，需要迁移')).toHaveCount(0);
    const recorded = await page.evaluate(() => Reflect.get(window, 'launcherCalls'));
    expect(recorded).toEqual([['remove', 'r-0123456789abcdef']]);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('an installed host opens the connect screen with only its four details and closes the launcher dialog after open', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-connect-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [], noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-existing' };
      const version = '0.3.0-rc.5'; let failing = true, clientOld = false;
      const makeCheck = () => ({ mode: 'connect', versions: [], installed: version,
        ...(clientOld && { installedIncompatible: true }),
        checks: [{ id: 'linux', status: 'pass', message: '仅支持 Linux amd64 或 arm64。' },
          { id: 'root', status: 'pass', message: 'SSH 已以 root 登录。' },
          { id: 'owner', status: 'pass', message: '主机文件归属正确。' },
          failing ? { id: 'host-files', status: 'fail', message: '无法读取主机的配置、证书或主机密钥。' }
            : { id: 'host-files', status: 'pass', message: '主机配置、证书和主机密钥可读取。' }],
        connect: { version, origin: 'https://existing.example.invalid:8443', hostname: 'server-name', owner: 'root',
          cert: { fingerprint256: 'AA:BB:CC:DD', validTo: '2029-01' },
          ...(clientOld && { incompatible: { installed: version, minHost: '0.3.0-rc.5', clientNeed: '0.3.0-rc.9', clientDev: true } }) } });
      Object.assign(window, { setupCalls: calls, setFailing: (value: boolean) => { failing = value; },
        setClientOld: (value: boolean) => { clientOld = value; }, polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '首次连接这台服务器，请先核对指纹。' };
          },
          close: async (id: string) => { calls.push(id); },
          action: async (id: string, input: { action: string; name?: string }) => {
            calls.push([id, input]);
            switch (input.action) {
              case 'poll': return { ok: true, progress: null };
              case 'check': return { ok: true, check: makeCheck() };
              case 'open': if (input.name === 'taken') return { ok: false, code: 'remote-failed', message: '已添加这个连接地址。' };
                return input.name === 'server-name' ? { ok: true,
                  opened: { origin: 'https://existing.example.invalid:8443', version, cert: { fingerprint256: 'AA:BB:CC:DD', validTo: '2029-01' } } }
                  : { ok: false, code: 'invalid', message: '请输入一个远程主机名称（不超过 60 字，不含控制字符）。' };
              default: return { ok: false, code: 'not-found', message: 'SSH 会话已结束，请重新登录。' };
            }
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    // 连接屏只显示已安装版本、只读地址、证书和主机名；失败项禁用主按钮并就近说明。
    await expect(dialog.getByText('已安装版本')).toBeVisible();
    await expect(dialog.getByText('0.3.0-rc.5')).toBeVisible();
    await expect(dialog.getByText('https://existing.example.invalid:8443')).toBeVisible();
    await expect(dialog.getByText('已钉住 · SHA256 AA:BB:CC:DD · 2029-01 到期')).toBeVisible();
    await expect(dialog.getByLabel('主机名称')).toHaveValue('server-name');
    await expect(dialog.getByText('对外访问')).toHaveCount(0);
    await expect(dialog.getByLabel('端口')).toHaveCount(0);
    await expect(dialog.getByRole('radiogroup', { name: '版本' })).toHaveCount(0);
    await expect(dialog.getByText('无法读取主机的配置、证书或主机密钥。')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '连接这台主机' })).toBeDisabled();
    await expect(dialog.getByText('检查未通过，无法连接。')).toBeVisible();
    // 返回 ① 再连一次：客户端太旧时显示更新客户端的说明，主按钮置灰且不给「升级主机」。
    await dialog.getByRole('button', { name: '返回' }).click();
    await page.evaluate(() => { const setFailing = Reflect.get(window, 'setFailing') as (value: boolean) => void;
      const setClientOld = Reflect.get(window, 'setClientOld') as (value: boolean) => void; setFailing(false); setClientOld(true); });
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    await expect(dialog.getByText('请用开发版重新构建客户端（需要 0.3.0-rc.9 或更新版本）。')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '升级主机' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '连接这台主机' })).toBeDisabled();
    await dialog.getByRole('button', { name: '返回' }).click();
    await page.evaluate(() => (Reflect.get(window, 'setClientOld') as (value: boolean) => void)(false));
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    const connectExisting = dialog.getByRole('button', { name: '连接这台主机' });
    await expect(connectExisting).toBeEnabled();
    await dialog.getByLabel('主机名称').fill('taken');
    await connectExisting.click();
    await expect(dialog.getByText('已添加这个连接地址。')).toBeVisible();
    await dialog.getByLabel('主机名称').fill('server-name');
    await page.evaluate(() => { const real = window.setTimeout; const closers: (() => void)[] = []; Reflect.set(window, 'zeroTimers', closers);
      window.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => { if (ms === 0) { closers.push(fn); return 0; } return real(fn, ms, ...args); }) as typeof setTimeout; });
    await connectExisting.click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
      ['fixture-session', { action: 'open', name: 'server-name', recover: true }]);
    // 完成标题在自动关闭前渲染为「已连接到主机」；启动页定时关闭回调执行后对话框移除。
    await expect(dialog.getByText('已连接到主机')).toBeVisible();
    await expect(dialog.getByText('主机页面已打开。')).toBeVisible();
    await page.evaluate(() => (Reflect.get(window, 'zeroTimers') as (() => void)[]).splice(0).forEach(fn => fn()));
    await expect(dialog).toHaveCount(0);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('a repin that starts a fresh install does not send the saved row id on open', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-repin-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:repin-install' };
      const version = '0.3.0-dev.20261211.1';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' },
        { id: 'tools', status: 'pass', message: '安装工具齐全。' },
        { id: 'ports', status: 'pass', message: '将使用 8443、8444（AIHub 8420）。' }];
      let started = false, installed = false, polls = 0;
      Object.assign(window, { setupCalls: calls, setInstalled: () => { installed = true; }, polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [{ id: 'r-box', local: false, name: 'box', origin: 'https://box.example.invalid:8443',
          current: false, status: 'offline', offlineReason: 'cert-mismatch' }],
        manageWorkstation: async () => ({ host: 'box.example.invalid', port: 22, user: 'root' }),
        openWorkstation: async () => ({ ok: true }), removeWorkstation: async () => ({ ok: true }),
        editWorkstation: async () => ({ ok: true }), localAction: async () => ({ ok: true }),
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
          },
          close: async (id: string) => { calls.push(id); },
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'poll') {
              if (!started || installed) return { ok: true, progress: null };
              return { ok: true, progress: polls++ === 0
                ? { status: 'running', op: { id: 'op_install', kind: 'install', to: version },
                  events: [{ step: 'claim', ev: 'start', t: '2026-12-16T12:00:00Z' }] }
                : { status: 'committed', op: { id: 'op_install', kind: 'install', to: version },
                  events: [{ step: 'commit', ev: 'committed' }] } };
            }
            if (input.action === 'check') return { ok: true, check: installed
              ? { mode: 'connect', checks: passChecks, versions: [], installed: version, port: 8443,
                connect: { version, origin: 'https://box.example.invalid:8443', hostname: 'box', owner: 'root' } }
              : { mode: 'install', checks: passChecks, port: 8443, versions: [{ version, source: { type: 'channel', channel: 'dev' } }] } };
            if (input.action === 'start') { started = true; return { ok: true }; }
            if (input.action === 'open') return { ok: true, opened: { origin: 'https://box.example.invalid:8443', version } };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: 'box 的更多操作' }).click();
    await page.getByRole('menuitem', { name: '重新钉证书并更新主机密钥（SSH）' }).click();
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    await dialog.getByLabel('对外地址').fill('box.example.invalid');
    await dialog.getByRole('button', { name: '安装', exact: true }).click();
    await expect(dialog.getByText('主机已装好')).toBeVisible({ timeout: 10000 });
    await dialog.getByRole('button', { name: '打开主机' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
      ['fixture-session', { action: 'open', name: 'box.example.invalid' }]);
    const opened = await page.evaluate(() => (Reflect.get(window, 'setupCalls') as [string, { action?: string; savedId?: string }][])
      .filter(entry => Array.isArray(entry) && entry[1]?.action === 'open').map(entry => entry[1]));
    expect(opened).toEqual([{ action: 'open', name: 'box.example.invalid' }]);
    // The same repin against an already-installed host (connect mode) keeps carrying the saved row id.
    await page.evaluate(() => (Reflect.get(window, 'setInstalled') as () => void)());
    await page.getByRole('button', { name: 'box 的更多操作' }).click();
    await page.getByRole('menuitem', { name: '重新钉证书并更新主机密钥（SSH）' }).click();
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    await expect(dialog.getByText('已安装版本')).toBeVisible();
    await dialog.getByRole('button', { name: '连接这台主机' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
      ['fixture-session', { action: 'open', name: 'box', savedId: 'r-box', recover: true }]);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('the wizard moves its bar on click, clears an expired record, and offers abandon after a minute of waiting', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-pending-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [], noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-pending' };
      const version = '0.3.0-dev.20261211.1';
      let pendingCheck: (() => void) | undefined, pendingStart: (() => void) | undefined;
      let delayCheck = true, expired = false, waiting = false;
      const listeners = new Set<(event: unknown) => void>();
      const emit = (event: unknown) => { for (const listener of [...listeners]) listener(event); };
      const check = { mode: 'install', port: 8443, versions: [{ version, source: { type: 'channel', channel: 'dev' } }],
        checks: [{ id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' }] };
      Object.assign(window, { setupCalls: calls, releaseCheck: () => pendingCheck?.(), releaseStart: () => pendingStart?.(),
        setExpired: () => { expired = true; }, setWaiting: () => { expired = false; waiting = true; },
        polyforgeLauncher: { dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
          workstations: async () => [], localAvailability: async () => null,
          nativeSetup: {
            identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
            connect: async (input: { trust?: string }) => {
              calls.push(input);
              return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
                : { ok: false, code: 'host-unknown', hostKey, message: '首次连接这台服务器，请先核对指纹。' };
            },
            close: async (id: string) => { calls.push(id); },
            onCheckProgress: (listener: (event: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
            action: async (id: string, input: { action: string }) => {
              calls.push([id, input]);
              switch (input.action) {
                case 'poll': return { ok: true, progress: expired ? { status: 'expired', events: [] } : waiting ? { status: 'waiting',
                  op: { id: 'op_install', kind: 'install', to: version }, events: [{ step: 'claim', ev: 'start', t: '2026-12-16T12:00:00Z', attempt: 1 }] } : null };
                case 'check':
                  if (delayCheck) { delayCheck = false; await new Promise<void>(resolve => { pendingCheck = resolve; }); }
                  return { ok: true, check };
                case 'start':
                  emit({ kind: 'prepare', step: 'recheck', state: 'running' });
                  if (!pendingStart) await new Promise<void>(resolve => { pendingStart = resolve; });
                  return { ok: true };
                case 'abandon': return { ok: true };
                default: return { ok: false, code: 'not-found', message: 'SSH 会话已结束，请重新登录。' };
              }
            },
          } },
      });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await dialog.getByRole('checkbox', { name: '我已核对，指纹一致' }).check();
    const trust = dialog.getByRole('button', { name: '信任并连接' });
    await trust.click();
    // The click enters ② at once and shows checking while the preflight reply is still pending.
    await expect(dialog.locator('.workstation-dialog-steps [aria-current="step"]')).toContainText('检查');
    await expect(dialog.getByText('检查中')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '登录服务器', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '返回' })).toBeDisabled();
    await page.evaluate(() => (Reflect.get(window, 'releaseCheck') as () => void)());
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).toBeEnabled();
    const install = dialog.getByRole('button', { name: '安装', exact: true });
    await install.click();
    await expect(dialog.locator('.workstation-dialog-steps [aria-current="step"]')).toContainText('安装');
    await expect(dialog.getByText('正在启动安装…')).toBeVisible();
    await expect(dialog.locator('.native-wizard-prepare-steps')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).toHaveCount(0);
    await page.evaluate(() => (Reflect.get(window, 'releaseStart') as () => void)());
    // An expired saved record returns to ② with its notice.
    await page.evaluate(() => (Reflect.get(window, 'setExpired') as () => void)());
    await expect(dialog.getByText('上次操作记录已失效，已清除。')).toBeVisible({ timeout: 5000 });
    await expect(dialog.locator('.workstation-dialog-steps [aria-current="step"]')).toContainText('检查');
    // A waiting record offers 「放弃这条记录」 after a minute; abandoning drops it and re-checks.
    await page.evaluate(() => (Reflect.get(window, 'setWaiting') as () => void)());
    await dialog.getByRole('button', { name: '安装', exact: true }).click();
    await expect(dialog.getByText('正在等待主机写入操作记录')).toBeVisible({ timeout: 5000 });
    await page.evaluate(() => { const real = Date.now; Date.now = () => real() + 61_000; });
    const abandon = dialog.getByRole('button', { name: '放弃这条记录' });
    await expect(abandon).toBeVisible({ timeout: 4000 });
    await abandon.click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
      ['fixture-session', { action: 'abandon' }]);
    const starts = await page.evaluate(() => (Reflect.get(window, 'setupCalls') as [string, { action?: string }][])
      .filter(entry => Array.isArray(entry) && entry[1]?.action === 'start').length);
    expect(starts).toBe(2);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

type StreamCheck = { id: string; status: string; message: string };
type StreamSetup = { mode: 'install' | 'connect'; ids: string[]; checks: StreamCheck[]; failFirst?: string; startFailure?: string;
  incompatible?: boolean; full?: { checks: StreamCheck[]; versions?: unknown[] } };
const streamInstallIds = ['linux', 'root', 'glibc', 'tools', 'git', 'owner', 'legacy-units', 'ports', 'disk'];
const streamInstallChecks: StreamCheck[] = [
  { id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' }, { id: 'root', status: 'pass', message: 'SSH 已以 root 登录。' },
  { id: 'glibc', status: 'pass', message: 'glibc 满足要求。' }, { id: 'tools', status: 'pass', message: '安装工具齐全。' },
  { id: 'git', status: 'warn', message: '建议安装 Git。' }, { id: 'owner', status: 'pass', message: '主机文件归属正确。' },
  { id: 'legacy-units', status: 'pass', message: '没有旧的 systemd 单元。' },
  { id: 'other-pf-daemon', status: 'warn', message: '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。' },
  { id: 'ports', status: 'pass', message: '将使用 8443、8444（AIHub 8420）。' }, { id: 'disk', status: 'pass', message: '安装与状态磁盘各有至少 1 GiB 空间。' }];
const streamConnectChecks: StreamCheck[] = [
  { id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' }, { id: 'root', status: 'pass', message: 'SSH 已以 root 登录。' },
  { id: 'owner', status: 'pass', message: '主机文件归属正确。' }, { id: 'host-files', status: 'pass', message: '主机配置、证书和主机密钥可读取。' }];
const emitCheck = (page: Page, id: string, status: string, message: string) => page.evaluate(({ id, status, message }) =>
  (Reflect.get(window, 'emitItem') as (id: string, status: string, message: string) => void)(id, status, message), { id, status, message });

async function openStreamWizard(page: Page, launcher: { origin: string }, options: StreamSetup) {
  await page.addInitScript((options) => {
    const calls: unknown[] = [], listeners = new Set<(event: unknown) => void>(), releases: (() => void)[] = [];
    const noop = () => {}, hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-stream' };
    let currentRun = '', checks = 0, liveSession = '', failedStart = false;
    const emit = (event: unknown) => { for (const listener of [...listeners]) listener(event); };
    Object.assign(window, {
      setupCalls: calls,
      emitItem: (id: string, status: string, message: string) => emit({ run: currentRun, kind: 'item', id, status, message }),
      emitStale: (run: string, id: string, status: string, message: string) => emit({ run, kind: 'item', id, status, message }),
      emitPrepare: (step: string, state: string, code?: string) => emit({ kind: 'prepare', step, state, ...(code !== undefined && { code }) }),
      releaseCheck: (index = 0) => { releases[index]?.(); },
      polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            if (input.trust !== hostKey.fingerprint) return { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
            liveSession = 'fixture-session';
            return { ok: true, session: 'fixture-session', hostKey, keyAdded: false };
          },
          close: async (id: string) => { calls.push(id); if (id === liveSession) liveSession = ''; },
          onCheckProgress: (listener: (event: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
          action: async (id: string, input: { action: string; run?: string }) => {
            calls.push([id, input]);
            if (!liveSession || id !== liveSession) return { ok: false, code: 'not-found', message: 'SSH 会话已结束，请重新登录。' };
            if (input.action === 'poll') return { ok: true, progress: null };
            if (input.action !== 'check') {
              if (input.action === 'start') {
                emit({ kind: 'prepare', step: 'recheck', state: 'running' });
                if (options.startFailure && !failedStart) {
                  failedStart = true;
                  emit({ kind: 'prepare', step: 'download', state: 'running' });
                  emit({ kind: 'prepare', step: 'download', state: 'fail', code: 'fetch' });
                  return { ok: false, code: 'remote-failed', message: options.startFailure };
                }
              }
              return { ok: true };
            }
            const index = checks++;
            currentRun = input.run ?? '';
            emit({ run: currentRun, kind: 'start', mode: options.mode, ids: options.ids });
            await new Promise<void>(resolve => { releases[index] = resolve; });
            if (index === 0 && options.failFirst) return { ok: false, code: 'remote-failed', message: options.failFirst };
            if (index > 0 && options.full) return { ok: true, check: { checks: options.full.checks, versions: options.full.versions ?? [], installed: '0.3.0-rc.5' } };
            const version = options.mode === 'connect' ? '0.3.0-rc.5' : '0.3.0-dev.20261211.1';
            return { ok: true, check: options.mode === 'connect'
              ? { mode: 'connect', versions: [], installed: version, checks: options.checks,
                connect: { version, origin: 'https://existing.example.invalid:8443', hostname: 'server-name', owner: 'root',
                  ...(options.incompatible && { incompatible: { installed: version, minHost: '0.3.0-rc.6' } }) } }
              : { checks: options.checks, versions: [{ version, source: { type: 'channel', channel: 'dev' } }], port: 8443 } };
          },
        },
      },
    });
  }, options);
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
  const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
  await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
  await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
  await trustConnection(dialog);
  return dialog;
}
test('the connect screen shows one connecting line while SSH login is pending', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-connect-pending-')), launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const noop = () => {}, hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-pending-line' };
      let release: (() => void) | undefined;
      Object.assign(window, { releaseConnect: () => release?.(), polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            if (input.trust !== hostKey.fingerprint) return { ok: false, code: 'host-unknown', hostKey, message: '首次连接这台服务器，请先核对指纹。' };
            await new Promise<void>(resolve => { release = resolve; });
            return { ok: true, session: 'fixture-session', hostKey, keyAdded: false };
          },
          close: async () => {}, onCheckProgress: () => () => {},
          action: async () => ({ ok: true, progress: null }),
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
    await trustConnection(dialog);
    await expect(dialog.locator('.native-wizard-pending')).toHaveCount(0);
    await expect(dialog.getByText('正在通过 SSH 连接…')).toHaveCount(1);
    await page.evaluate(() => (Reflect.get(window, 'releaseConnect') as () => void)());
  } finally { await launcher.close(); await rm(cache, { recursive: true, force: true }); }
});
test('login enters the checks screen at once and streams each item as it arrives', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-stream-')), launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    const dialog = await openStreamWizard(page, launcher, { mode: 'install', ids: streamInstallIds, checks: streamInstallChecks });
    const rows = dialog.locator('.native-wizard-checks > li');
    await expect(rows).toHaveCount(9); await expect(rows).toHaveText(Array.from({ length: 9 }, () => '检查中'));
    await expect(rows.first()).toHaveAttribute('data-check', 'linux');
    await expect(rows.first()).toHaveAttribute('data-status', 'checking');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '登录服务器', exact: true })).toHaveCount(0);
    await expect(dialog.getByText('对外访问')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).toHaveCount(0);
    await emitCheck(page, 'linux', 'pass', 'Linux amd64 已支持。');
    await expect(rows.first()).toHaveAttribute('data-status', 'pass'); await expect(rows.first()).toContainText('Linux amd64 已支持。');
    await expect(rows.nth(1)).toHaveAttribute('data-status', 'checking');
    await emitCheck(page, 'other-pf-daemon', 'warn', '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。');
    await expect(rows).toHaveCount(10);
    expect(await rows.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-check')))).toEqual([
      'linux', 'root', 'glibc', 'tools', 'git', 'owner', 'legacy-units', 'other-pf-daemon', 'ports', 'disk']);
    await expect(dialog.locator('li[data-check="other-pf-daemon"]')).toHaveAttribute('data-status', 'warn');
    await page.evaluate(() => (Reflect.get(window, 'releaseCheck') as () => void)());
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).toBeEnabled();
    await expect(dialog.getByText('对外访问')).toBeVisible(); await expect(rows).toHaveCount(10);
    await expect(dialog.locator('li[data-check="tools"]')).toHaveAttribute('data-status', 'pass');
    // A line from the finished run arriving after its reply does not update the check rows.
    await emitCheck(page, 'tools', 'fail', '迟到的失败');
    await expect(dialog.locator('li[data-check="tools"]')).toHaveAttribute('data-status', 'pass');
  } finally { await launcher.close(); await rm(cache, { recursive: true, force: true }); }
});
test('a failed check keeps finished rows, marks pending rows unfinished, and rechecks with a new run', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-check-fail-')), launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    const checks = streamInstallChecks.filter(row => row.id !== 'other-pf-daemon');
    const dialog = await openStreamWizard(page, launcher, { mode: 'install', ids: streamInstallIds, checks, failFirst: '检查中断了' });
    const rows = dialog.locator('.native-wizard-checks > li');
    await expect(rows).toHaveCount(9);
    await emitCheck(page, 'linux', 'pass', 'Linux amd64 已支持。');
    await emitCheck(page, 'tools', 'fail', '请安装 curl、tar、sha256sum、setsid、nohup、flock 和 openssl。');
    await page.evaluate(() => (Reflect.get(window, 'releaseCheck') as (index: number) => void)(0));
    await expect(dialog.getByText('检查中断了')).toBeVisible();
    await expect(dialog.locator('li[data-check="linux"]')).toHaveAttribute('data-status', 'pass');
    await expect(dialog.locator('li[data-check="tools"]')).toHaveAttribute('data-status', 'fail');
    await expect(dialog.getByText('apt-get install -y curl tar coreutils util-linux openssl')).toBeVisible();
    await expect(dialog.locator('.native-wizard-checks > li[data-status="unfinished"]')).toHaveCount(7);
    await expect(dialog.locator('li[data-check="owner"]')).toContainText('未完成');
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: '重新检查' }).click();
    await expect(rows).toHaveCount(9); await expect(rows).toHaveText(Array.from({ length: 9 }, () => '检查中'));
    await expect(dialog.getByText('检查中断了')).toHaveCount(0);
    const runs = await page.evaluate(() => (Reflect.get(window, 'setupCalls') as [string, { action?: string; run?: string }][])
      .filter(entry => Array.isArray(entry) && entry[1]?.action === 'check').map(entry => entry[1]?.run));
    expect(runs).toHaveLength(2); expect(runs[0]).toMatch(/^[a-f0-9]{32}$/); expect(runs[1]).not.toBe(runs[0]);
    await page.evaluate(() => (Reflect.get(window, 'releaseCheck') as (index: number) => void)(1));
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).toBeEnabled();
    await expect(dialog.getByText('对外访问')).toBeVisible();
  } finally { await launcher.close(); await rm(cache, { recursive: true, force: true }); }
});
test('a failed upgrade recheck restores the connect screen rows with the restored check', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-upgrade-rows-')), launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    const checks = streamConnectChecks.map(row => row.id === 'owner' ? { ...row, status: 'warn' } : row);
    const dialog = await openStreamWizard(page, launcher, { mode: 'connect', ids: ['linux', 'root', 'owner', 'host-files'], checks,
      incompatible: true, full: { checks: streamInstallChecks } });
    await page.evaluate(() => (Reflect.get(window, 'releaseCheck') as (index: number) => void)(0));
    await expect(dialog.locator('.native-wizard-checks > li')).toHaveCount(1);
    await dialog.getByRole('button', { name: '升级主机', exact: true }).click();
    // The upgrade rechecks before starting; no prepare event yet, so the screen stays put.
    await expect(dialog.locator('.native-wizard-prepare-steps')).toHaveCount(0);
    await expect(dialog.locator('.native-wizard-checks > li')).toHaveCount(1);
    await page.evaluate(() => (Reflect.get(window, 'releaseCheck') as (index: number) => void)(1));
    await expect(dialog.getByText('未发现适用于此机器的原生版本。')).toBeVisible();
    await expect(dialog.locator('.native-wizard-checks > li')).toHaveCount(1);
    await expect(dialog.locator('li[data-check="owner"]')).toHaveAttribute('data-status', 'warn');
  } finally { await launcher.close(); await rm(cache, { recursive: true, force: true }); }
});
test('a stale run event is ignored after a recheck starts a new run', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-stale-run-')), launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    const checks = streamInstallChecks.filter(row => row.id !== 'other-pf-daemon');
    const dialog = await openStreamWizard(page, launcher, { mode: 'install', ids: streamInstallIds, checks, failFirst: '检查中断了' });
    await page.evaluate(() => (Reflect.get(window, 'releaseCheck') as (index: number) => void)(0));
    await expect(dialog.getByText('检查中断了')).toBeVisible();
    const first = await page.evaluate(() => (Reflect.get(window, 'setupCalls') as [string, { action?: string; run?: string }][])
      .filter(entry => Array.isArray(entry) && entry[1]?.action === 'check').map(entry => entry[1]?.run)[0]!);
    await dialog.getByRole('button', { name: '重新检查' }).click();
    const rows = dialog.locator('.native-wizard-checks > li');
    await expect(rows).toHaveText(Array.from({ length: 9 }, () => '检查中'));
    await page.evaluate(run => (Reflect.get(window, 'emitStale') as (...args: string[]) => void)(run, 'linux', 'pass', 'Linux amd64 已支持。'), first);
    await expect(rows.first()).toHaveAttribute('data-status', 'checking');
    await page.evaluate(() => (Reflect.get(window, 'releaseCheck') as (index: number) => void)(1));
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).toBeEnabled();
  } finally { await launcher.close(); await rm(cache, { recursive: true, force: true }); }
});
test('a preparation failure keeps its failed step and retry entry, and late prepare events are ignored', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-prepare-fail-')), launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    const checks = streamInstallChecks.filter(row => row.id !== 'other-pf-daemon');
    const dialog = await openStreamWizard(page, launcher, { mode: 'install', ids: streamInstallIds, checks, startFailure: '下载主机包失败' });
    await page.evaluate(() => (Reflect.get(window, 'releaseCheck') as (index: number) => void)(0));
    await dialog.getByRole('button', { name: '安装', exact: true }).click();
    await expect(dialog.locator('[data-prepare="download"]')).toHaveAttribute('data-state', 'fail');
    await expect(dialog.getByText('下载主机包失败').first()).toBeVisible();
    await page.evaluate(() => (Reflect.get(window, 'emitPrepare') as (step: string, state: string) => void)('verify', 'running'));
    await expect(dialog.locator('[data-prepare="verify"]')).toHaveAttribute('data-state', 'pending');
    await expect(dialog.locator('[data-prepare="download"]')).toHaveAttribute('data-state', 'fail');
    await dialog.getByRole('button', { name: '重试', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (Reflect.get(window, 'setupCalls') as [string, { action?: string; start?: unknown }][])
      .filter(entry => Array.isArray(entry) && entry[1]?.action === 'start').length)).toBe(2);
    const starts = await page.evaluate(() => (Reflect.get(window, 'setupCalls') as [string, { action?: string; start?: unknown }][])
      .filter(entry => Array.isArray(entry) && entry[1]?.action === 'start').map(entry => entry[1]?.start));
    expect(starts[1]).toEqual(starts[0]);
  } finally { await launcher.close(); await rm(cache, { recursive: true, force: true }); }
});
test('an installed host streams all checks on the connect screen before showing its four details', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-connect-stream-')), launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    const dialog = await openStreamWizard(page, launcher, { mode: 'connect',
      ids: ['linux', 'root', 'owner', 'host-files'], checks: streamConnectChecks });
    const rows = dialog.locator('.native-wizard-checks > li');
    await expect(dialog.locator('.workstation-dialog-steps li')).toHaveCount(3);
    await expect(dialog.locator('.workstation-dialog-steps [aria-current="step"]')).toContainText('检查');
    await expect(rows).toHaveCount(4); await expect(rows).toHaveText(Array.from({ length: 4 }, () => '检查中'));
    await expect(dialog.getByText('已安装版本')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '连接这台主机' })).toHaveCount(0);
    await emitCheck(page, 'linux', 'pass', 'Linux amd64 已支持。');
    await expect(dialog.locator('li[data-check="linux"]')).toHaveAttribute('data-status', 'pass');
    await expect(rows.nth(1)).toHaveAttribute('data-status', 'checking');
    await page.evaluate(() => (Reflect.get(window, 'releaseCheck') as () => void)());
    await expect(dialog.getByText('已安装版本')).toBeVisible();
    await expect(dialog.getByText('https://existing.example.invalid:8443')).toBeVisible();
    await expect(dialog.getByLabel('主机名称')).toHaveValue('server-name');
    await expect(rows).toHaveCount(0); await expect(dialog.getByRole('button', { name: '连接这台主机' })).toBeEnabled();
  } finally { await launcher.close(); await rm(cache, { recursive: true, force: true }); }
});

test('connect-existing offers 管理主机, shows the starting hint while a stopped host starts and reports the local port when healthy', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-recover-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [], listeners = new Set<(event: unknown) => void>(), noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-recover' };
      const version = '0.3.0-rc.5';
      const origin = 'https://existing.example.invalid:9543';
      const makeCheck = () => ({ mode: 'connect', versions: [], installed: version,
        checks: [{ id: 'linux', status: 'pass', message: 'Linux amd64 已支持。' },
          { id: 'root', status: 'pass', message: 'SSH 已以 root 登录。' },
          { id: 'owner', status: 'pass', message: '主机文件归属正确。' },
          { id: 'host-files', status: 'pass', message: '主机配置、证书和主机密钥可读取。' }],
        connect: { version, origin, hostname: 'server-name', owner: 'root' } });
      const emit = (event: unknown) => { for (const listener of [...listeners]) listener(event); };
      let mode = 'started';
      let pendingOpen: (() => void) | undefined;
      Object.assign(window, { setupCalls: calls, setMode: (value: string) => { mode = value; },
        releaseOpen: () => pendingOpen?.(), polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '首次连接这台服务器，请先核对指纹。' };
          },
          close: async () => {},
          onCheckProgress: (listener: (event: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
          action: async (id: string, input: { action: string; recover?: boolean }) => {
            calls.push([id, input]);
            switch (input.action) {
              case 'poll': return { ok: true, progress: null };
              case 'check': return { ok: true, check: makeCheck() };
              case 'open':
                if (mode === 'port') return { ok: false, code: 'remote-failed',
                  message: `${origin} 连不上：主机在服务器上运行正常。请检查端口映射、防火墙（放行 9543 和 9544）或对外地址。` };
                emit({ kind: 'starting-host' });
                await new Promise<void>(resolve => { pendingOpen = resolve; });
                return { ok: true, opened: { origin, version } };
              default: return { ok: false, code: 'not-found', message: 'SSH 会话已结束，请重新登录。' };
            }
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    const connectExistingHost = async () => {
      await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
      await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
      await trustConnection(dialog);
      await expect(dialog.getByRole('button', { name: '连接这台主机' })).toBeEnabled();
    };
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    await connectExistingHost();
    await expect(dialog.getByRole('button', { name: '管理主机' })).toBeVisible();
    await page.evaluate(() => { const real = window.setTimeout; const closers: (() => void)[] = [];
      Reflect.set(window, 'zeroTimers', closers);
      window.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
        if (ms === 0) { closers.push(fn); return 0; } return real(fn, ms, ...args);
      }) as typeof setTimeout; });
    await dialog.getByRole('button', { name: '连接这台主机' }).click();
    await expect(dialog.getByText('主机未运行，正在启动…')).toBeVisible();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
      ['fixture-session', { action: 'open', name: 'server-name', recover: true }]);
    await page.evaluate(() => (Reflect.get(window, 'releaseOpen') as () => void)());
    await expect(dialog.getByText('已连接到主机')).toBeVisible();
    await page.evaluate(() => (Reflect.get(window, 'zeroTimers') as (() => void)[]).splice(0).forEach(fn => fn()));
    await expect(dialog).toHaveCount(0);
    await page.evaluate(() => (Reflect.get(window, 'setMode') as (value: string) => void)('port'));
    await page.getByRole('button', { name: '添加远程主机（SSH）' }).click({ timeout: 3000 });
    await connectExistingHost();
    await dialog.getByRole('button', { name: '连接这台主机' }).click();
    await expect(dialog.getByText('放行 9543 和 9544')).toBeVisible();
    await expect(dialog.getByText('https://existing.example.invalid:9543 连不上')).toBeVisible();
  } finally { await launcher.close(); await rm(cache, { recursive: true, force: true }); }
});
