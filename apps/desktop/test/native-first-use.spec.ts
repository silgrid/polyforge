// carries: apps/desktop/src/launcher/**, apps/desktop/src/renderer/{App.tsx,settings/NativeRemoteDialog.tsx}
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Locator } from '@playwright/test';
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
      const version = '0.3.0-rc.5-local.20261211T1200';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux x86_64 · systemd 已运行。' },
        { id: 'tools', status: 'pass', message: '安装工具齐全。' },
        { id: 'other-pf-daemon', status: 'warn', message: '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。' },
        { id: 'ports', status: 'pass', message: '将使用 8443、8444（AIHub 8420）。' }];
      // The host idles until the install starts; then two running polls and the commit.
      let started = false, polls = 0;
      Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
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
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'check') return { ok: true, check: { checks: passChecks,
              versions: [{ version, source: { type: 'dev' } }], port: 8443 } };
            if (input.action === 'poll') return started ? (polls++ < 2
              ? { ok: true, progress: { status: 'running', op: { id: 'op_install', kind: 'install', to: version }, events: [
                { step: 'claim', ev: 'done', t: '2026-12-16T12:00:00Z' },
                { step: 'host-files', ev: 'start', t: '2026-12-16T12:00:05Z' }] } }
              : { ok: true, progress: { status: 'committed', op: { id: 'op_install', kind: 'install', to: version },
                events: [{ step: 'commit', ev: 'committed' }] } })
              : { ok: true, progress: null };
            if (input.action === 'start') { started = true; return { ok: true }; }
            if (input.action === 'open') return { ok: true,
              opened: { origin: 'https://fixture.example.invalid:8443', version,
                cert: { fingerprint256: 'AA:BB:CC', validTo: '2028-02' } } };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '安装远程 Linux 原生主机' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await expect(dialog).toBeVisible();
    await dialog.locator('summary').click();
    await expect(dialog.locator('pre[aria-label="追加到 authorized_keys"]')).toContainText('/root/.ssh/authorized_keys');
    await expect(dialog.locator('pre[aria-label="追加到 authorized_keys"]')).toContainText('AAAAC3NzaC1lZDI1NTE5');
    await expect(dialog.getByRole('button', { name: '复制追加命令' })).toBeVisible();
    // ① 连接: the primary stays gray until the address parses, with the reason beside it.
    const connect = dialog.getByRole('button', { name: '连接', exact: true });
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
    await expect(dialog.getByText('0.3.0-rc.5-local.20261211T1200')).toBeVisible();
    await expect(dialog.getByText('开发版')).toBeVisible();
    await dialog.getByRole('button', { name: '安装', exact: true }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-rc.5-local.20261211T1200',
        address: 'fixture.example.invalid', port: 8443 } },
    ]);
    // ③ 安装: the running version, the Chinese step list, and the auto-poll's commit into ④.
    await expect(dialog.getByText('正在安装 0.3.0-rc.5-local.20261211T1200')).toBeVisible();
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
    await dialog.getByRole('button', { name: '打开主机' }).click();
    await expect(dialog.getByText('已钉住 · SHA256 AA:BB:CC · 2028-02 到期')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '打开主机' })).toHaveCount(0);
    await expect(dialog.getByText('主机页面已打开。')).toBeVisible();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'open', name: 'Fixture Linux' },
    ]);
    // 管理主机 hands the wizard's own session over: the manage window opens attached, reads the host through it,
    // and closing it leaves the wizard's dialog open.
    await dialog.getByRole('button', { name: '管理主机' }).click();
    const manage = page.getByRole('dialog', { name: '管理 Fixture Linux' });
    await expect(manage).toBeVisible();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
      ['fixture-session', { action: 'check-uninstall' }]);
    await manage.getByLabel('关闭').click();
    await expect(manage).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('关闭').click();
    await expect(dialog).toHaveCount(0);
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
      const version = '0.3.0-rc.5-local.20261211T1200';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux x86_64 · systemd 已运行。' },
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
                { id: 'linux', status: 'pass', message: 'Linux x86_64 · systemd 已运行。' },
                { id: 'tools', status: 'fail', message: '请安装 curl、tar、sha256sum、systemd-run 和 openssl。' },
                { id: 'ports', status: 'fail', message: '端口 8443 被 caddy 占用。' }], versions: [], port: 8443 }
              : { checks: passChecks, port: 8443, versions: [
                { version: '0.3.0-rc.4-local.20261211T0930', source: { type: 'dev' },
                  incompatible: '低于本应用需要的最低主机版本 0.3.0-rc.5，暂不能安装' },
                { version, source: { type: 'dev' } },
                { version: '0.3.0-rc.6', source: { type: 'channel', channel: 'rc' } }] } };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '安装远程 Linux 原生主机' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '连接', exact: true }).click();
    await trustConnection(dialog);
    await expect(dialog.getByText('端口 8443 被 caddy 占用。')).toBeVisible();
    // A failed check names its fix, the bar marks ② red, and 安装 stays gray with the reason beside it.
    await expect(dialog.getByText('apt-get install -y curl tar sha256sum systemd-run openssl')).toBeVisible();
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
      const version = '0.3.0-rc.5-local.20261211T1200';
      const stationLog = '12:42:47 pf daemon: refusing to start: default Cell (/var/lib/polyforge/station/config/config.toml)\n' +
        '12:42:52 station: engine down, retry in 30s';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux x86_64 · systemd 已运行。' },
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
              versions: [{ version, source: { type: 'dev' } }], port: 8443 } };
            if (input.action === 'station-log') return { ok: true, stationLog };
            if (input.action === 'start') { started = true; return { ok: true }; }
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '安装远程 Linux 原生主机' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '连接', exact: true }).click();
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
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-rc.5-local.20261211T1200',
        address: 'fixture.example.invalid', port: 8443 } },
    ]);
    // The failure card hands the session to the manage window too.
    await dialog.getByRole('button', { name: '管理主机' }).click();
    const manage = page.getByRole('dialog', { name: '管理 fixture.example.invalid' });
    await expect(manage).toBeVisible();
    await manage.getByLabel('关闭').click();
    await expect(manage).toHaveCount(0);
    await dialog.getByRole('button', { name: '返回检查' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
      ['fixture-session', { action: 'check', port: 8443 }]);
    // The failed record is dropped: ② with its fresh preflight, no retry card left.
    await expect(dialog.getByText('安装工具齐全。')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '重试' })).toHaveCount(0);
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
    await page.getByRole('button', { name: '安装远程 Linux 原生主机' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '连接', exact: true }).click();
    await trustConnection(dialog);
    await expect(dialog.getByText('主机上有一项操作正在进行')).toBeVisible();
    await expect(dialog.getByText('升级 0.3.0-rc.6')).toBeVisible();
    await expect(dialog.getByText('另一台电脑的桌面客户端')).toBeVisible();
    await expect(dialog.getByText('12-15 10:33 · 启动主机')).toBeVisible();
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

test('an interrupted operation offers the cleanup command and the recheck after it', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-rc.5-local.20261211T1200';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux x86_64 · systemd 已运行。' },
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
            if (input.action === 'poll') return { ok: true, progress: { status: 'blocked', interrupted: true,
              events: [], busy: { kind: 'install', client: '旧版本的桌面客户端', startedAt: '12-15 10:33',
                step: 'select', phase: 'stuck', to: '0.3.0-rc.5-local.20261215T0934', id: 'op_stale',
                attempt: 1, pid: 99, events: [] } } };
            if (input.action === 'check') return { ok: true, check: { checks: passChecks,
              versions: [{ version, source: { type: 'dev' } }], port: 8443 } };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '安装远程 Linux 原生主机' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '连接', exact: true }).click();
    await trustConnection(dialog);
    await expect(dialog.getByText('上次操作中断，没有完成')).toBeVisible();
    await expect(dialog.getByText('这是旧版本安装留下的未完成记录，不能续跑；把记录挪开后可重新安装。')).toBeVisible();
    await expect(dialog.getByText(/host-op\.stale-op_stale\.json/)).toBeVisible();
    await dialog.getByRole('button', { name: '我已清理，重新检查' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
      ['fixture-session', { action: 'check', port: 8443 }]);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('an ordinary account sends its sudo password once with the install and the dialog forgets it', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-rc.5-local.20261211T1200';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux x86_64 · systemd 已运行。' },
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
            if (input.action === 'check') return { ok: true, check: { checks: passChecks,
              versions: [{ version, source: { type: 'dev' } }], port: 8443 } };
            if (input.action === 'poll') return { ok: true, progress: null };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '安装远程 Linux 原生主机' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('登录账户').fill('installer');
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '连接', exact: true }).click();
    await trustConnection(dialog);
    const password = dialog.getByLabel(/sudo 密码/);
    await password.fill('fixture-sudo-secret');
    await dialog.getByRole('button', { name: '安装', exact: true }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-rc.5-local.20261211T1200',
        address: 'fixture.example.invalid', port: 8443 }, password: 'fixture-sudo-secret' },
    ]);
    await expect(password).toHaveValue('');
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
      const version = '0.3.0-rc.5-local.20261211T1200';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux x86_64 · systemd 已运行。' },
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
              versions: [{ version, source: { type: 'dev' } }], port: 8443 } };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '安装远程 Linux 原生主机' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await page.getByRole('button', { name: '连接', exact: true }).click();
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
      const version = '0.3.0-rc.5-local.20261211T1200';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux x86_64 · systemd 已运行。' },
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
              versions: [{ version, source: { type: 'dev' } }], port: 8443 } };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '安装远程 Linux 原生主机' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await trustConnection(dialog);
    // The adopted install shows the record's own version (no preflight ran to choose one).
    await expect(dialog.getByText('正在安装 0.3.0-rc.5-local.20261211T1200')).toBeVisible();
    // Its failure keeps the retry card, and the retry names the same version — not an empty string.
    await expect(dialog.getByText('主机引擎没有启动，安装已回退')).toBeVisible({ timeout: 10000 });
    await dialog.getByRole('button', { name: '重试' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-rc.5-local.20261211T1200',
        address: 'fixture.example.invalid' } },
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
      const version = '0.3.0-rc.5-local.20261211T1200';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux x86_64 · systemd 已运行。' },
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
              versions: [{ version, source: { type: 'dev' } }], port: 8443 } };
            if (input.action === 'request') return { ok: true, requested: true };
            if (input.action === 'start') { started = true; return { ok: true }; }
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '安装远程 Linux 原生主机' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await page.getByRole('button', { name: '连接', exact: true }).click();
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

test('an ordinary account\'s failed install asks for the sudo password again beside 重试', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const version = '0.3.0-rc.5-local.20261211T1200';
      const passChecks = [
        { id: 'linux', status: 'pass', message: 'Linux x86_64 · systemd 已运行。' },
        { id: 'tools', status: 'pass', message: '安装工具齐全。' },
        { id: 'other-pf-daemon', status: 'warn', message: '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。' },
        { id: 'ports', status: 'pass', message: '将使用 8443、8444（AIHub 8420）。' }];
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
                { step: 'host-files', ev: 'start', t: '2026-12-16T12:00:05Z' }] } }
              : { ok: true, progress: { status: 'failed', op: { id: 'op_install', kind: 'install', to: version },
                reason: 'sudo 密码不对', events: [
                  { step: 'claim', ev: 'fail', code: 'sudo', t: '2026-12-16T12:00:10Z' }] } })
              : { ok: true, progress: null };
            if (input.action === 'station-log') return { ok: true, stationLog: '' };
            if (input.action === 'check') return { ok: true, check: { checks: passChecks,
              versions: [{ version, source: { type: 'dev' } }], port: 8443 } };
            if (input.action === 'start') { started = true; return { ok: true }; }
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '安装远程 Linux 原生主机' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
    await dialog.getByLabel('登录账户').fill('installer');
    await dialog.getByLabel('服务器地址').fill('fixture.example.invalid');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await trustConnection(dialog);
    // The first start spends the sudo password; the failure card asks for it again beside 重试.
    await dialog.getByLabel(/sudo 密码/).fill('fixture-sudo-secret');
    await dialog.getByRole('button', { name: '安装', exact: true }).click();
    await expect(dialog.getByText('sudo 密码不对')).toBeVisible({ timeout: 10000 });
    const again = dialog.getByLabel(/sudo 密码/);
    await expect(again).toHaveValue('');
    await again.fill('fixture-sudo-again');
    await dialog.getByRole('button', { name: '重试' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-rc.5-local.20261211T1200',
        address: 'fixture.example.invalid', port: 8443 }, password: 'fixture-sudo-again' },
    ]);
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
