// The launcher's saved-row repairs: the 「⋯」 menu's repin flow over a real host-unknown/host-changed SSH handshake,
// the offline reason sentences and repair buttons, the edit dialog, the local host's interrupted record, its unfinished
// install and an open that finds it down, and the row that takes a press anywhere.
import { expect, test, type Page } from '@playwright/test';
import { launcherHarness } from './vite-harness.ts';

const launcher = launcherHarness();

test('row menu 重新钉证书 asks for the unknown host key, binds the saved id and opens the host', async ({ page }) => {
  await page.addInitScript(() => {
    const noop = () => {};
    const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:row-fingerprint' };
    const calls: unknown[] = [];
    const rows = [{ id: 'r-box', local: false, name: 'box', origin: 'https://203.0.113.10:8443', current: false,
      status: 'offline', offlineReason: 'cert-mismatch' }];
    let push: (next: unknown[]) => void = noop;
    Object.assign(window, { rowCalls: calls, pushRows: (next: unknown[]) => push(next), polyforgeLauncher: {
      dark: false, onTheme: noop, onStatus: noop, onLocalOp: noop,
      onWorkstations: (listener: (next: unknown[]) => void) => { push = listener; },
      workstations: async () => rows,
      openWorkstation: async (id: string) => { calls.push(['open-workstation', id]); return { ok: true }; },
      manageWorkstation: async (id: string) => { calls.push(['manage-workstation', id]); return { host: '203.0.113.10', port: 22, user: 'root' }; },
      removeWorkstation: async () => ({ ok: true }),
      editWorkstation: async () => ({ ok: true }),
      localAction: async () => ({ ok: true }),
      nativeSetup: {
        identity: async () => ({ publicKey: 'ssh-ed25519 synthetic', fingerprint: 'SHA256:key', appendCommand: 'echo key' }),
        connect: async (input: { trust?: string; attempt: string }) => {
          calls.push(['connect', input]);
          if (input.trust === undefined) return { ok: false, code: 'host-unknown', hostKey, message: '首次连接这台服务器，请先核对指纹。' };
          if (input.trust !== hostKey.fingerprint) return { ok: false, code: 'host-changed', hostKey: { ...hostKey, fingerprint: 'SHA256:other' }, message: '服务器指纹变了。' };
          return { ok: true, session: 'fixture-session', hostKey, keyAdded: false };
        },
        close: async (id: string) => { calls.push(['close', id]); },
        action: async (_id: string, input: { action: string; name?: string; savedId?: string }) => {
          calls.push(['action', input]);
          if (input.action === 'poll') return { ok: true, progress: null };
          if (input.action === 'check') return { ok: true, check: { mode: 'connect', checks: [], versions: [], port: 8443, installed: '0.3.0-rc.5',
            connect: { version: '0.3.0-rc.5', origin: 'https://203.0.113.10:8443', hostname: '203.0.113.10', owner: 'root' } } };
          if (input.action === 'open') {
            if (input.savedId !== 'r-box') return { ok: false, code: 'remote-failed', message: '缺少保存的主机。' };
            rows[0]!.status = 'online';
            delete (rows[0] as { offlineReason?: string }).offlineReason;
            push(rows);
            return { ok: true, opened: { origin: 'https://203.0.113.10:8443', version: '0.3.0-rc.5',
              cert: { fingerprint256: 'AA:BB:CC', validTo: '2028-02' } } };
          }
          return { ok: false, code: 'not-found', message: 'SSH 会话已结束，请重新登录。' };
        },
      },
    } });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  await page.getByRole('button', { name: 'box 的更多操作' }).click();
  const menu = page.getByRole('menu', { name: 'box 的更多操作' });
  await expect(menu.getByRole('menuitem')).toHaveText(['检查', '编辑名称/地址', '重新钉证书并更新主机密钥（SSH）', '管理（SSH）', '移除']);
  await menu.getByRole('menuitem', { name: '重新钉证书并更新主机密钥（SSH）' }).click();
  const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('服务器地址')).toHaveValue('203.0.113.10');
  // A saved host's wizard: no tab to add another host by.
  await expect(dialog.getByRole('tablist')).toHaveCount(0);
  await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
  await expect(dialog.getByText('首次连接 203.0.113.10:22')).toBeVisible();
  const trust = dialog.getByRole('button', { name: '信任并连接' });
  await expect(trust).toBeDisabled();
  await dialog.getByRole('checkbox', { name: '我已核对，指纹一致' }).check();
  await trust.click();
  await expect(dialog.getByText('已安装版本')).toBeVisible();
  await dialog.getByRole('button', { name: '连接这台主机' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'rowCalls'))).toContainEqual(
    ['action', { action: 'open', name: '203.0.113.10', savedId: 'r-box', recover: true }]);
  const connects = await page.evaluate(() => (Reflect.get(window, 'rowCalls') as unknown[][])
    .filter(call => call[0] === 'connect').map(call => call[1] as { trust?: string; replace?: boolean }));
  expect(connects.map(input => input.trust)).toEqual([undefined, 'SHA256:row-fingerprint']);
  expect(connects.some(input => input.replace === true)).toBe(false);
  // The open action's pushed row update removes the offline badge; the launcher dialog closes after opening.
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#hosts li').filter({ hasText: 'box' }).locator('.badge')).toHaveCount(0);
});

test('a changed host key and a rejected password keep the login open with their real reasons', async ({ page }) => {
  await page.addInitScript(() => {
    const noop = () => {};
    const knownHostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:known' };
    const newKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:new' };
    const calls: unknown[] = [];
    Object.assign(window, { rowCalls: calls, polyforgeLauncher: {
      dark: false, onTheme: noop, onStatus: noop, onLocalOp: noop, onWorkstations: noop,
      workstations: async () => [{ id: 'r-box', local: false, name: 'box', origin: 'https://203.0.113.10:8443', current: false,
        status: 'offline', offlineReason: 'auth-expired' }],
      openWorkstation: async () => ({ ok: true }), manageWorkstation: async () => null,
      removeWorkstation: async () => ({ ok: true }), editWorkstation: async () => ({ ok: true }), localAction: async () => ({ ok: true }),
      nativeSetup: {
        identity: async () => ({ publicKey: 'ssh-ed25519 synthetic', fingerprint: 'SHA256:key', appendCommand: 'echo key' }),
        connect: async (input: { host: string; trust?: string; replace?: boolean }) => {
          calls.push(input);
          if (input.host === 'changed.example' && (input.trust === undefined || input.replace !== true)) {
            return { ok: false, code: 'host-changed', hostKey: newKey, knownHostKey, message: '服务器指纹变了（重装或被冒充），请先在服务器上核对。' };
          }
          if (input.host === 'reject.example') return { ok: false, code: 'auth-rejected', message: '服务器拒绝了登录。', field: 'password' };
          return { ok: true, session: 'fixture-session', hostKey: newKey, keyAdded: false };
        },
        close: async () => {},
        action: async (_id: string, input: { action: string }) => {
          calls.push(input);
          if (input.action === 'poll') return { ok: true, progress: null };
          if (input.action === 'check') return { ok: true, check: { checks: [], versions: [] } };
          return { ok: false, code: 'not-found', message: 'SSH 会话已结束，请重新登录。' };
        },
      },
    } });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  // auth-expired row offers 更新主机密钥 and 管理（SSH）.
  const row = page.locator('#hosts li').filter({ hasText: 'box' });
  await expect(row.getByRole('button', { name: '更新主机密钥' })).toBeVisible();
  await expect(row.getByRole('button', { name: '管理（SSH）' })).toBeVisible();
  await row.getByRole('button', { name: '更新主机密钥' }).click();
  const dialog = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
  await dialog.getByLabel('服务器地址').fill('changed.example');
  await dialog.getByRole('button', { name: '登录服务器', exact: true }).click();
  await expect(dialog.getByText('changed.example:22 的指纹和上次不同')).toBeVisible();
  await expect(dialog.getByText('SHA256:known')).toBeVisible();
  await expect(dialog.getByText('SHA256:new')).toBeVisible();
  const trust = dialog.getByRole('button', { name: '信任并连接' });
  await expect(trust).toBeDisabled();
  await dialog.getByRole('checkbox', { name: '我已在服务器上核对' }).check();
  await trust.click();
  await expect.poll(() => page.evaluate(() => (Reflect.get(window, 'rowCalls') as { trust?: string; replace?: boolean }[])
    .some(input => input.trust === 'SHA256:new' && input.replace === true))).toBe(true);
  await dialog.getByLabel('关闭').click();
  await expect(dialog).toHaveCount(0);
  // A rejected password keeps its server sentence beside the button.
  await row.getByRole('button', { name: '更新主机密钥' }).click();
  const again = page.getByRole('dialog', { name: '添加远程 Linux 主机' });
  await again.getByLabel('服务器地址').fill('reject.example');
  await again.getByRole('radio', { name: /密码/ }).click();
  await again.getByLabel(/密码/).fill('bad-secret');
  await again.getByRole('button', { name: '登录服务器', exact: true }).click();
  await expect(again.getByRole('alert')).toContainText('服务器拒绝了登录。');
  await again.getByRole('button', { name: '取消' }).click();
});

test('offline rows name their reason, offer the matching repair and the edit dialog saves or shows refusals', async ({ page }) => {
  await page.addInitScript(() => {
    const noop = () => {};
    const calls: unknown[] = [];
    let failEdit = true;
    Object.assign(window, { rowCalls: calls, polyforgeLauncher: {
      dark: false, onTheme: noop, onStatus: noop, onLocalOp: noop, onWorkstations: noop,
      workstations: async () => [
        { id: 'r-untrusted', local: false, name: 'untrusted', origin: 'https://203.0.113.11:8443', current: false,
          status: 'offline', offlineReason: 'cert-untrusted' },
        { id: 'r-https', local: false, name: 'plain-http', origin: 'http://203.0.113.12:8443', current: false,
          status: 'unchecked', offlineReason: 'https-required' },
      ],
      openWorkstation: async (id: string) => { calls.push(['open', id]); return { ok: true }; },
      manageWorkstation: async () => null, removeWorkstation: async () => ({ ok: true }),
      localAction: async () => ({ ok: true }),
      editWorkstation: async (id: string, change: unknown) => {
        calls.push(['edit', id, change]);
        if (failEdit) { failEdit = false; return { ok: false, code: 'duplicate', message: '这个主机名称已存在。' }; }
        return { ok: true };
      },
      nativeSetup: { identity: async () => ({}), connect: async () => ({ ok: false, code: 'not-found', message: 'x' }), close: async () => {},
        action: async () => ({ ok: true }) },
    } });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  const untrusted = page.locator('#hosts li').filter({ hasText: 'untrusted' });
  await expect(untrusted.getByText('这台主机的 HTTPS 证书不受系统信任；请通过 SSH 重新钉证书。')).toBeVisible();
  await expect(untrusted.locator('.badge')).toHaveText('证书不受信');
  await expect(untrusted.getByRole('button', { name: '重新钉证书' })).toBeVisible();
  await expect(untrusted.getByRole('button', { name: '重新连接' })).toBeVisible();
  const http = page.locator('#hosts li').filter({ hasText: 'plain-http' });
  await expect(http.getByText('这个地址是 HTTPS，请改用 https://。')).toBeVisible();
  await expect(http.locator('.badge')).toHaveCount(0);
  await http.getByRole('button', { name: '编辑地址' }).click();
  const edit = page.getByRole('dialog', { name: '编辑名称/地址' });
  await expect(edit.getByLabel('主机名称')).toHaveValue('plain-http');
  await expect(edit.getByLabel('主机地址')).toHaveValue('http://203.0.113.12:8443');
  await edit.getByLabel('主机地址').fill('https://203.0.113.12:8443');
  await edit.getByRole('button', { name: '保存' }).click();
  await expect(edit.getByRole('alert')).toHaveText('这个主机名称已存在。');
  await edit.getByLabel('主机名称').fill('fixed-name');
  await edit.getByRole('button', { name: '保存' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'rowCalls'))).toContainEqual(
    ['edit', 'r-https', { name: 'fixed-name', origin: 'https://203.0.113.12:8443' }]);
  await expect(edit).toHaveCount(0);
});

test('an https-required row edit verifies a self-signed certificate before retrying with cert', async ({ page }) => {
  const pem = '-----BEGIN CERTIFICATE-----\nADD-C-FIXTURE\n-----END CERTIFICATE-----';
  await page.addInitScript(({ pem }) => {
    const noop = () => {};
    const calls: unknown[] = [];
    let saved = false;
    const certificate = { pem, fingerprint256: 'AA:BB:CC:DD:EE:FF', validTo: '2028-02' };
    Object.assign(window, { rowCalls: calls, polyforgeLauncher: {
      dark: false, onTheme: noop, onStatus: noop, onLocalOp: noop, onWorkstations: noop,
      workstations: async () => [saved
        ? { id: 'r-https', local: false, name: 'plain-http', origin: 'https://203.0.113.12:8443', current: false, status: 'online' }
        : { id: 'r-https', local: false, name: 'plain-http', origin: 'http://203.0.113.12:8443', current: false,
          status: 'unchecked', offlineReason: 'https-required' }],
      openWorkstation: async () => ({ ok: true }),
      manageWorkstation: async () => null, removeWorkstation: async () => ({ ok: true }), localAction: async () => ({ ok: true }),
      editWorkstation: async (id: string, change: { name?: string; origin?: string; cert?: string }) => {
        calls.push(['edit', id, change]);
        if (change.origin === 'https://tls-plain.example:8443') {
          return { ok: false, code: 'tls', message: '无法验证 tls-plain.example:8443 的 HTTPS 证书。' };
        }
        if (!change.cert) {
          return { ok: false, code: 'tls', message: '无法验证 203.0.113.12:8443 的 HTTPS 证书。', certificate };
        }
        if (change.cert !== pem) return { ok: false, code: 'tls', message: '证书不匹配。' };
        saved = true;
        return { ok: true };
      },
      nativeSetup: { identity: async () => ({}), connect: async () => ({ ok: false, code: 'not-found', message: 'x' }), close: async () => {},
        action: async () => ({ ok: true }) },
    } });
  }, { pem });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  const row = page.locator('#hosts li').filter({ hasText: 'plain-http' });
  await row.getByRole('button', { name: '编辑地址' }).click();
  const edit = page.getByRole('dialog', { name: '编辑名称/地址' });
  const address = edit.getByLabel('主机地址');
  // A TLS refusal without a captured certificate stays an ordinary alert.
  await address.fill('https://tls-plain.example:8443');
  await edit.getByRole('button', { name: '保存' }).click();
  await expect(edit.getByRole('alert')).toHaveText('无法验证 tls-plain.example:8443 的 HTTPS 证书。');
  await expect(edit.locator('.row-edit-cert')).toBeHidden();
  // A self-signed refusal shows its fingerprint, expiry and both verify commands; saving waits for the check.
  await address.fill('https://203.0.113.12:8443');
  await edit.getByRole('button', { name: '保存' }).click();
  await expect(edit.getByText('无法验证 203.0.113.12:8443 的 HTTPS 证书')).toBeVisible();
  const note = edit.locator('.row-edit-note').first();
  await expect(note).toContainText('证书 SHA-256 指纹');
  await expect(note.locator('code')).toHaveText('AA:BB:CC:DD:EE:FF');
  await expect(note).toContainText('2028-02 到期');
  await expect(edit.locator('pre[aria-label="服务器核对命令（root 安装）"]')).toHaveText(
    'openssl x509 -in /var/lib/polyforge/station/host/tls/server.crt -noout -fingerprint -sha256');
  await expect(edit.locator('pre[aria-label="服务器核对命令（普通账户）"]')).toHaveText(
    'openssl x509 -in ~/.local/state/polyforge/station/host/tls/server.crt -noout -fingerprint -sha256');
  await expect(edit.getByRole('button', { name: '保存' })).toBeDisabled();
  await expect(edit.getByText('请先勾选已核对指纹一致。')).toBeVisible();
  // Changing the address drops the captured certificate and its check.
  await address.fill('https://other.example:8443');
  await expect(edit.locator('.row-edit-cert')).toBeHidden();
  await expect(edit.getByRole('button', { name: '保存' })).toBeEnabled();
  await address.fill('https://203.0.113.12:8443');
  await edit.getByRole('button', { name: '保存' }).click();
  await expect(edit.locator('.row-edit-cert')).toBeVisible();
  await expect(edit.getByRole('button', { name: '保存' })).toBeDisabled();
  await edit.getByRole('checkbox', { name: '我已核对，指纹一致' }).check();
  const retry = edit.getByRole('button', { name: '信任证书并连接' });
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect.poll(() => page.evaluate(() => (Reflect.get(window, 'rowCalls') as unknown[][])
    .filter(call => call[0] === 'edit').map(call => call[2] as { cert?: string }).filter(change => change.cert !== undefined)))
    .toEqual([{ name: 'plain-http', origin: 'https://203.0.113.12:8443', cert: pem }]);
  await expect(edit).toHaveCount(0);
  // The saved row refreshes: the https-required reason and its edit repair are gone.
  await expect(row.getByText('这个地址是 HTTPS，请改用 https://。')).toHaveCount(0);
  await expect(row.getByRole('button', { name: '编辑地址' })).toHaveCount(0);
  await expect(row.getByText('https://203.0.113.12:8443')).toBeVisible();
});

test('the local interrupted record resumes or cleans with immediate busy feedback, a failure\'s log scrolls, and a stopped host says so', async ({ page }) => {
  await page.addInitScript(() => {
    const noop = () => {};
    const calls: unknown[] = [];
    let emit: (view: unknown) => void = noop;
    let push: (rows: unknown[]) => void = noop;
    let release: () => void = noop;
    let localPhase: 'stopped' | 'running' = 'stopped';
    const localRows = () => [{ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', current: false,
      status: 'offline', localPhase }];
    Object.assign(window, { rowCalls: calls, emitLocalOp: (view: unknown) => emit(view),
      releaseResume: () => release(),
      setLocalPhase: (phase: 'stopped' | 'running') => { localPhase = phase; push(localRows()); },
      polyforgeLauncher: {
        dark: false, onTheme: noop, onStatus: noop,
        onWorkstations: (listener: (rows: unknown[]) => void) => { push = listener; },
        onLocalOp: (listener: (view: unknown) => void) => { emit = listener; },
        workstations: async () => localRows(),
        openWorkstation: async () => ({ ok: false, code: 'not-found', message: '本机主机未在运行' }),
        manageWorkstation: async () => null, removeWorkstation: async () => ({ ok: true }),
        editWorkstation: async () => ({ ok: true }),
        localAction: async (action: string) => {
          calls.push(['local', action]);
          if (action === 'resume') await new Promise<void>(resolve => { release = resolve; });
          return { ok: true };
        },
        nativeSetup: { identity: async () => ({}), connect: async () => ({ ok: false, code: 'not-found', message: 'x' }), close: async () => {},
          action: async () => ({ ok: true }) },
      } });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  await page.evaluate(() => (Reflect.get(window, 'emitLocalOp') as (view: unknown) => void)({
    kind: 'install', startedAt: '2026-12-16T00:00:00.000Z', step: 'host-files',
    interrupted: { id: 'op-1', kind: 'install', step: 'host-files', startedAt: '2026-12-16T00:00:00.000Z', to: '0.3.0-rc.5', resumable: true },
  }));
  await expect(page.getByText('上次操作中断，没有完成')).toBeVisible();
  const row = page.locator('#hosts li').first();
  const resume = row.getByRole('button', { name: '续跑' });
  await resume.click();
  await expect(resume).toHaveAttribute('data-busy', 'true');
  await expect(resume).toHaveAttribute('aria-busy', 'true');
  await expect(resume).toBeDisabled();
  await expect(page.locator('#action-feedback')).toContainText('正在续跑…');
  expect(await page.evaluate(() => Reflect.get(window, 'rowCalls'))).toContainEqual(['local', 'resume']);
  await page.evaluate(() => (Reflect.get(window, 'releaseResume') as () => void)());
  await row.getByRole('button', { name: '清理记录' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'rowCalls'))).toContainEqual(['local', 'clean']);
  await expect(page.getByText('已清理中断记录。')).toBeVisible();
  // A failed operation's long log scrolls under the mouse, and a long line wraps.
  await page.evaluate(() => (Reflect.get(window, 'emitLocalOp') as (view: unknown) => void)({
    kind: 'install', startedAt: '2026-12-16T00:00:00.000Z', step: 'verify', done: 'failed', code: 'hostop-verify-timeout',
    log: Array.from({ length: 40 }, (_, i) => `line ${i} /Users/fixture/.local/state/polyforge/station/${'x'.repeat(90)}`).join('\n'),
  }));
  const log = row.locator('.local-op-log pre');
  expect(await log.evaluate(pre => [pre.scrollWidth <= pre.clientWidth, pre.scrollHeight > pre.clientHeight])).toEqual([true, true]);
  await log.hover();
  await page.mouse.wheel(0, 200);
  await expect.poll(() => log.evaluate(pre => pre.scrollTop)).toBeGreaterThan(0);
  // A running row whose host just stopped says 本机主机未在运行 in #status.
  await page.evaluate(() => (Reflect.get(window, 'emitLocalOp') as (view: unknown) => void)(null));
  await page.evaluate(() => (Reflect.get(window, 'setLocalPhase') as (phase: string) => void)('running'));
  await page.getByRole('button', { name: '打开' }).click();
  await expect(page.locator('#status')).toHaveText('本机主机未在运行');
  await expect(page.locator('#status')).toHaveClass(/error/);
});

/** The launcher with this Mac's host in `phase` and one saved host; opens and local actions land in `rowCalls`. */
async function openRows(page: Page, phase: 'running' | 'unfinished', openResult: object = { ok: true }) {
  await page.addInitScript(({ phase, openResult }) => {
    const noop = () => {};
    const calls: unknown[] = [];
    let emit: (view: unknown) => void = noop;
    Object.assign(window, { rowCalls: calls, emitLocalOp: (view: unknown) => emit(view), polyforgeLauncher: {
      dark: false, onTheme: noop, onStatus: noop, onWorkstations: noop, onQuit: noop,
      onLocalOp: (listener: (view: unknown) => void) => { emit = listener; },
      importOffer: async () => ({ available: false }),
      workstations: async () => [
        { id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', status: 'online', localPhase: phase },
        { id: 'r-box', local: false, name: 'box', origin: 'https://203.0.113.20:8443', status: 'online' }],
      openWorkstation: async (id: string) => { calls.push(['open', id]); return openResult; },
      localAction: async (action: string) => { calls.push(['local', action]); return { ok: true }; },
    } });
  }, { phase, openResult });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  await expect(page.locator('#hosts li')).toHaveCount(2);
}
const rowCalls = (page: Page) => page.evaluate(() => Reflect.get(window, 'rowCalls') as unknown[][]);
const emitLocalOp = (page: Page, view: object) => page.evaluate(view => (Reflect.get(window, 'emitLocalOp') as (view: unknown) => void)(view), view);

test('an install that did not finish says why on 本机\'s row and offers only 重新安装', async ({ page }, info) => {
  // No colour transition half way through a screenshot.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openRows(page, 'unfinished');
  await emitLocalOp(page, { kind: 'install', startedAt: '2026-12-24T08:00:00.000Z',
    interrupted: { id: 'op-2', kind: 'install', step: 'host-files', startedAt: '2026-12-24T08:00:00.000Z', to: '0.3.0-rc.5', resumable: false,
      code: 'hostop-readiness-timeout' },
    log: 'pf daemon: refusing to start: the lock is held' });
  const row = page.locator('#hosts li').first();
  await expect(row.getByText('安装没有完成', { exact: true })).toBeVisible();
  await expect(row.locator('.host-name')).toHaveText('本机');
  await expect(row.locator('.badge.unfinished')).toHaveText('安装没有完成');
  await expect(row.getByText('原因：主机启动后迟迟没有就绪。', { exact: true })).toBeVisible();
  await expect(row.locator('.local-interrupted-meta')).toHaveText(/^安装 0\.3\.0-rc\.5 · (\d{4}-)?\d\d-\d\d \d\d:\d\d$/);
  await expect(row.getByText('the lock is held')).toBeVisible();
  await expect(row.getByRole('button')).toHaveText(['重新安装']);
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await page.screenshot({ path: info.outputPath(`unfinished-${theme}.png`) });
  }
  const button = row.getByRole('button', { name: '重新安装' });
  expect(await button.evaluate(node => getComputedStyle(node).borderTopWidth), 'it looks like a button').toBe('1px');
  await button.click();
  await expect.poll(() => rowCalls(page), { timeout: 20_000 }).toEqual([['local', 'install']]);
  // The rest of the row, its reason included, is the same button.
  await expect(button).toBeEnabled();
  for (const [index, part] of ['.host-name', '.host-hint', '.local-interrupted'].entries()) {
    const box = (await row.locator(part).boundingBox())!;
    await page.mouse.click(box.x + 6, box.y + 6);
    await expect.poll(async () => (await rowCalls(page)).length, { timeout: 20_000 }).toBe(index + 2);
    await expect(button).toBeEnabled();
  }
  // A retry that failed before it began has its own sentence, with one full stop.
  const interrupted = { id: 'op-2', kind: 'install', step: 'host-files', startedAt: '2026-12-24T08:00:00.000Z', resumable: false, code: '没有可安装的本机主机版本。' };
  await emitLocalOp(page, { kind: 'install', startedAt: interrupted.startedAt, interrupted });
  await expect(row.locator('#local-op-line')).toHaveText('原因：没有可安装的本机主机版本。');
  // While the reinstall runs the row shows its progress, not the old mark.
  await emitLocalOp(page, { kind: 'install', startedAt: new Date().toISOString(), version: '0.3.0-rc.6' });
  await expect(button).toBeDisabled();
  await expect(row.locator('.badge')).toHaveCount(0);
});

test('a press held anywhere on a row opens it, this Mac\'s and a saved host\'s alike', async ({ page }) => {
  await openRows(page, 'running');
  for (const [index, id] of [[0, 'local'], [1, 'r-box']] as const) {
    const row = page.locator('#hosts li').nth(index);
    const press = async (x: number, y: number) => {
      const before = (await rowCalls(page)).length;
      await expect(row.locator('.host')).toBeEnabled();
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.waitForTimeout(150);
      const pressed = await row.evaluate(item => getComputedStyle(item).transform);
      await page.mouse.up();
      await expect.poll(async () => (await rowCalls(page)).slice(before), { timeout: 20_000 }).toEqual([['open', id]]);
      expect.soft(pressed, 'the whole row sinks').toBe('matrix(1, 0, 0, 1, 0, 1)');
    };
    const name = (await row.locator('.host').boundingBox())!, hint = (await row.locator('.host-hint').boundingBox())!, whole = (await row.boundingBox())!;
    await press(name.x + 6, name.y + name.height / 2);
    await press(hint.x + 6, hint.y + hint.height / 2);
    // A saved row ends in its 「⋯」 button: the edge beside it still belongs to the row.
    await press(whole.x + whole.width - 4, whole.y + whole.height / 2);
  }
});

test('opening this Mac\'s host while it is down says so with its log, until the next try', async ({ page }) => {
  await openRows(page, 'running', { ok: false, code: 'unreachable', message: '本机主机没有启动成功。', log: 'pf daemon: refusing to start: the lock is held' });
  await page.getByRole('button', { name: '打开' }).click();
  await expect(page.locator('#status')).toHaveText('本机主机没有启动成功。');
  const log = page.locator('#hosts li').first().locator('.local-op-log');
  await expect(log).toContainText('主机日志（末尾）：');
  await expect(log.locator('pre')).toHaveText('pf daemon: refusing to start: the lock is held');
  await page.evaluate(() => { (Reflect.get(window, 'polyforgeLauncher') as Record<string, unknown>).openWorkstation = async () => ({ ok: true }); });
  await page.getByRole('button', { name: '打开' }).click();
  await expect(log).toHaveCount(0);
  await expect(page.locator('#status')).toHaveText('');
});

test('the main SSH entry presses down, goes busy at once, shows slow text, blocks a second click and recovers on failure', async ({ page }) => {
  await page.route('**/src/launcher/native-setup.tsx*', route => route.fulfill({
    status: 200, contentType: 'text/javascript',
    body: `export async function openNativeSetup(trigger) {
      window.__wizardOpens = (window.__wizardOpens || 0) + 1;
      window.__wizardTriggerBusy = trigger.dataset.busy;
      if (window.__wizardFail) throw new Error('fixture failure');
      await new Promise(resolve => { window.__releaseWizard = resolve; });
    }`,
  }));
  await page.addInitScript(() => {
    const noop = () => {};
    const calls: unknown[] = [];
    let pushStatus: (message: string, busy: boolean) => void = noop;
    Object.assign(window, {
      rowCalls: calls,
      emitStatus: (message: string, busy: boolean) => pushStatus(message, busy),
      polyforgeLauncher: {
        dark: false, onTheme: noop, onLocalOp: noop, onWorkstations: noop,
        onStatus: (listener: (message: string, busy: boolean) => void) => { pushStatus = listener; },
        workstations: async () => [{ id: 'r-box', local: false, name: 'box', origin: 'https://203.0.113.20:8443', current: false,
          status: 'online' }], importOffer: async () => ({ available: false }),
        openWorkstation: async (id: string) => { calls.push(['open', id]); return { ok: true }; },
        addWorkstation: async () => ({ ok: true }),
        editWorkstation: async () => ({ ok: true }), testWorkstation: async () => ({ ok: true }), abortWorkstation: async () => ({ ok: true }),
        removeWorkstation: async () => ({ ok: true }), manageWorkstation: async () => null,
        localAction: async () => ({ ok: true }), importRun: async () => ({ ok: true, hosts: 0 }), importSkip: async () => {},
        forceQuit: async () => {}, nativeSetup: { identity: async () => ({}), connect: async () => ({ ok: false }), close: async () => {},
          action: async () => ({ ok: true }) },
      },
    });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  // The launcher's own stylesheet carries the press, busy spinner and reduced-motion rules.
  const rules = await page.evaluate(() => {
    const text: string[] = [];
    const walk = (list: CSSRuleList) => {
      for (const rule of Array.from(list)) {
        text.push(rule.cssText);
        const nested = (rule as CSSGroupingRule).cssRules;
        if (nested) walk(nested);
      }
    };
    for (const sheet of Array.from(document.styleSheets)) walk(sheet.cssRules);
    return text.join('\n');
  });
  expect(rules).toContain(':active');
  expect(rules).toContain('translateY(1px)');
  expect(rules).toContain('data-busy');
  expect(rules).toContain('launcher-button-spin');
  expect(rules).toContain('prefers-reduced-motion: reduce');
  const button = page.locator('#native-setup');
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(120);
  expect(await button.evaluate(el => getComputedStyle(el).transform)).toBe('matrix(1, 0, 0, 1, 0, 1)');
  await page.mouse.up();
  await expect(button).toHaveAttribute('data-busy', 'true');
  await expect(button).toHaveAttribute('aria-busy', 'true');
  await expect(button).toBeDisabled();
  await expect(page.locator('#action-feedback')).toBeHidden();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, '__wizardOpens'))).toBe(1);
  expect(await page.evaluate(() => Reflect.get(window, '__wizardTriggerBusy'))).toBe('true');
  // While one action runs every button carrying an action key is disabled, not only the clicked one.
  const rowButton = page.locator('#hosts button.host');
  const actionButtons = page.locator('button[data-action-key]');
  expect(await actionButtons.count()).toBeGreaterThanOrEqual(2);
  for (const item of await actionButtons.all()) await expect(item).toBeDisabled();
  // A status/error that arrived during the action survives a blocked click, and the clicked action does not run.
  await page.evaluate(() => (Reflect.get(window, 'emitStatus') as (message: string, busy: boolean) => void)('服务器拒绝了登录。', false));
  await expect(page.locator('#status')).toHaveText('服务器拒绝了登录。');
  await rowButton.evaluate(el => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  expect(await page.evaluate(() => Reflect.get(window, 'rowCalls'))).toEqual([]);
  await expect(page.locator('#status')).toHaveText('服务器拒绝了登录。');
  await expect(rowButton).toBeDisabled();
  // A click delivered while busy does not start the action again.
  await button.evaluate(el => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await expect(page.locator('#action-feedback')).toHaveText('处理中…', { timeout: 1000 });
  expect(await page.evaluate(() => Reflect.get(window, '__wizardOpens'))).toBe(1);
  await page.evaluate(() => (Reflect.get(window, '__releaseWizard') as () => void)());
  await expect(button).not.toHaveAttribute('data-busy', 'true', { timeout: 1500 });
  await expect(button).toBeEnabled();
  await expect(rowButton).toBeEnabled();
  await expect(page.locator('#action-feedback')).toBeHidden();
  // A failed open resets busy and shows the reason.
  await page.evaluate(() => { Object.assign(window, { __wizardFail: true }); });
  await button.click();
  await expect(page.locator('#status')).toHaveText('无法打开原生主机安装，请重试。');
  await expect(page.locator('#status')).toHaveClass(/error/);
  await expect(button).not.toHaveAttribute('aria-busy', 'true', { timeout: 1500 });
  await expect(button).toBeEnabled();
});

test('the row of a host being opened turns a spinner from the click until the open fails', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.addInitScript(() => {
    const noop = () => {};
    const row = (id: string, name: string) => ({ id, local: false, name, origin: `https://${name}.example.com:8443`, status: 'online' });
    Object.assign(window, { polyforgeLauncher: { dark: false, onTheme: noop, onLocalOp: noop, onWorkstations: noop, onStatus: noop,
      workstations: async () => [{ ...row('local', '本机'), local: true, localPhase: 'running' }, row('r-box', 'box'), row('r-lab', 'lab')],
      importOffer: async () => ({ available: false }), openWorkstation: () => new Promise(resolve => { Object.assign(window, { answerOpen: resolve }); }) } });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  const box = page.locator('.host[data-id="r-box"]'), lab = page.locator('.host[data-id="r-lab"]');
  await expect(box).toBeEnabled();
  const turning = (node: HTMLElement) => { const { animationName, borderTopStyle } = getComputedStyle(node, '::before'); return [animationName, borderTopStyle]; };
  // In the click's own frame, before the 300 ms sentence.
  expect(await box.evaluate((node: HTMLElement) => { node.click(); return getComputedStyle(node, '::before').animationName; })).toBe('launcher-button-spin');
  expect(await box.evaluate(turning)).toEqual(['launcher-button-spin', 'solid']);
  expect(await lab.evaluate(turning)).toEqual(['none', 'none']);
  await expect(lab).toBeDisabled();
  // The row keeps its name beside the spinner.
  await expect(box).toHaveCSS('color', await page.locator('body').evaluate(node => getComputedStyle(node).color));
  await page.screenshot({ path: info.outputPath('host-opening-launcher.png') });
  await page.evaluate(() => (Reflect.get(window, 'answerOpen') as (result: unknown) => void)({ ok: false, code: 'unreachable', message: 'box 当前离线。' }));
  await expect(page.locator('#status')).toHaveText('box 当前离线。');
  expect(await box.evaluate(turning)).toEqual(['none', 'none']);
  await expect(box).toBeEnabled();
  // This Mac's own running host turns too.
  const own = page.locator('.host[data-id="local"]');
  await own.click();
  expect(await own.evaluate(turning)).toEqual(['launcher-button-spin', 'solid']);
});

test('a saved row\'s 检查 starts the host and opens it once the services are ready', async ({ page }) => {
  await page.addInitScript(() => {
    const noop = () => {};
    const calls: unknown[] = [];
    let started = false;
    let paused = false;
    let degraded = false;
    let statusPolls = 0;
    const metrics = { times: [] as number[], current: 0, maxConcurrent: 0 };
    const rows = [{ id: 'r-box', local: false, name: 'box', origin: 'https://203.0.113.30:8443', current: false,
      status: 'offline', offlineReason: 'disconnected' }];
    const down = { v: 1, account: 'root', installed: true, current: '0.3.0-rc.5', hold: false, hostOp: null,
      supervisor: { running: false },
      services: { aihub: { running: false }, station: { running: false } },
      ports: { page: { port: 8443, listening: false }, preview: { port: 8444, listening: false }, aihub: { port: 8420, listening: false } },
      logs: { supervisor: 'supervisor tail line', station: 'station tail line', aihub: 'aihub tail line' },
      stationIssue: 'pf daemon: engine down' };
    const ready = { ...down, supervisor: { running: true, pid: 100, startedAt: '2026-12-16T10:00:00.000Z', version: '0.3.0-rc.5' },
      services: { aihub: { running: true, pid: 102, startedAt: '2026-12-16T10:00:02.000Z' },
        station: { running: true, pid: 101, startedAt: '2026-12-16T10:00:01.000Z' } },
      ports: { page: { port: 8443, listening: true }, preview: { port: 8444, listening: true }, aihub: { port: 8420, listening: true } },
      stationIssue: undefined };
    const degradedStatus = { ...ready, services: { ...ready.services, station: { running: false } },
      ports: { ...ready.ports, page: { port: 8443, listening: false } },
      logs: { ...ready.logs, station: 'station crash tail' }, stationIssue: 'pf daemon: crash loop' };
    const pausedStatus = { ...ready, hold: true,
      hostOp: { id: 'op-1', kind: 'upgrade', phase: 'running', step: 'start', attempt: 1, client: 'box', ownerAlive: false } };
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => {
      Object.assign(window, { __copied: text });
    } } });
    Object.assign(window, { rowCalls: calls, checkMetrics: metrics, setPaused: () => { paused = true; },
      setDegraded: () => { degraded = true; },
      polyforgeLauncher: {
        dark: false, onTheme: noop, onStatus: noop, onLocalOp: noop, onWorkstations: noop,
        workstations: async () => rows,
        refreshWorkstations: async () => { calls.push(['refresh-workstations']); return rows; },
        openWorkstation: async (id: string) => { calls.push(['open', id]); return { ok: true }; },
        manageWorkstation: async () => null,
        removeWorkstation: async () => ({ ok: true }), editWorkstation: async () => ({ ok: true }),
        localAction: async () => ({ ok: true }),
        nativeSetup: {
          identity: async () => ({}), connect: async () => ({ ok: false, code: 'not-found', message: 'x' }), close: async () => {},
          action: async () => ({ ok: true }),
          check: async (hostId: string, input: { action: string }) => {
            calls.push([hostId, input]);
            if (input.action === 'close') return { ok: true };
            if (input.action === 'start-host') {
              started = true;
              return { ok: true, start: { started: true } };
            }
            metrics.times.push(Date.now());
            metrics.current++;
            metrics.maxConcurrent = Math.max(metrics.maxConcurrent, metrics.current);
            try {
              if (!started) return { ok: true, status: paused ? pausedStatus : down };
              if (paused) return { ok: true, status: pausedStatus };
              statusPolls++;
              if (statusPolls === 1) await new Promise(resolve => setTimeout(resolve, 1_050));
              return { ok: true, status: degraded ? degradedStatus : statusPolls >= 2 ? ready : down };
            } finally {
              metrics.current--;
            }
          },
        },
      } });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  await page.getByRole('button', { name: 'box 的更多操作' }).click();
  await page.getByRole('menuitem', { name: '检查', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '检查 box' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('看管进程');
  await expect(dialog).toContainText('主机没有运行');
  await expect(dialog).toContainText('页面 8443 没有打开');
  await dialog.getByRole('button', { name: '复制诊断信息' }).click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __copied?: string }).__copied ?? '')).toBe(['检查 box',
    '看管进程: 未运行', 'Station: 未运行', 'AIHub: 未运行', '页面端口: 8443 · 未监听', '预览端口: 8444 · 未监听', 'AIHub 端口: 8420 · 未监听',
    '暂停（hold）: 未暂停', '主机操作: 无', '引擎原因: pf daemon: engine down', '', '[看管日志]', 'supervisor tail line',
    '[Station 日志]', 'station tail line', '[AIHub 日志]', 'aihub tail line'].join('\n'));
  await dialog.getByRole('button', { name: '启动', exact: true }).evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'rowCalls'))).toContainEqual(['r-box', { action: 'start-host' }]);
  const starts = await page.evaluate(() => (Reflect.get(window, 'rowCalls') as unknown[][])
    .filter(call => call[1] && (call[1] as { action?: string }).action === 'start-host').length);
  expect(starts).toBe(1);
  await expect(dialog).toContainText('正在启动…');
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'rowCalls')), { timeout: 12_000 })
    .toContainEqual(['refresh-workstations']);
  await expect(dialog).toHaveCount(0, { timeout: 12_000 });
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'rowCalls'))).toContainEqual(['open', 'r-box']);
  const refreshed = await page.evaluate(() => (Reflect.get(window, 'rowCalls') as unknown[][])
    .filter(call => call[0] === 'refresh-workstations').length);
  expect(refreshed).toBe(1);
  const metrics = await page.evaluate(() => Reflect.get(window, 'checkMetrics') as { times: number[]; maxConcurrent: number });
  expect(metrics.maxConcurrent).toBe(1);
  expect(metrics.times.length).toBeGreaterThanOrEqual(3);
  expect(metrics.times.at(-1)! - metrics.times.at(-2)!).toBeGreaterThanOrEqual(2_400);
  // The supervisor is running while station crashed: the window shows the reason and station's log, never 启动.
  await page.evaluate(() => (Reflect.get(window, 'setDegraded') as () => void)());
  await page.getByRole('button', { name: '检查', exact: true }).click();
  const crashed = page.getByRole('dialog', { name: '检查 box' });
  await expect(crashed).toContainText('pf daemon: crash loop');
  await expect(crashed).toContainText('station crash tail');
  await expect(crashed.getByRole('button', { name: '启动', exact: true })).toHaveCount(0);
  await crashed.getByLabel('关闭').click();
  // A paused host with an interrupted operation offers 管理主机 and never 启动.
  await page.evaluate(() => (Reflect.get(window, 'setPaused') as () => void)());
  await page.getByRole('button', { name: '检查', exact: true }).click();
  const paused = page.getByRole('dialog', { name: '检查 box' });
  await expect(paused).toContainText('上次升级没有完成');
  await expect(paused).toContainText('停在「启动主机」这一步。');
  await expect(paused.getByRole('button', { name: '启动', exact: true })).toHaveCount(0);
  await expect(paused.getByRole('button', { name: '管理主机', exact: true })).toBeVisible();
  // The copied text also holds what the rows leave out: process ids, start times, the pause and the operation.
  await paused.getByRole('button', { name: '复制诊断信息' }).click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __copied?: string }).__copied ?? '')).toBe(['检查 box',
    '看管进程: 运行中 · pid 100 · 启动于 2026-12-16T10:00:00.000Z · 版本 0.3.0-rc.5', 'Station: 运行中 · pid 101 · 启动于 2026-12-16T10:00:01.000Z',
    'AIHub: 运行中 · pid 102 · 启动于 2026-12-16T10:00:02.000Z', '页面端口: 8443 · 正在监听', '预览端口: 8444 · 正在监听', 'AIHub 端口: 8420 · 正在监听',
    '暂停（hold）: 已暂停（hold）', '主机操作: 升级 · 启动主机 · box · 已中断', '', '[看管日志]', 'supervisor tail line',
    '[Station 日志]', 'station tail line', '[AIHub 日志]', 'aihub tail line'].join('\n'));
});

test('检查 says no host is installed and keeps out of the SSH login panel when the host reports no install', async ({ page }) => {
  await page.addInitScript(() => {
    const noop = () => {};
    const calls: unknown[] = [];
    let reason = 'not-installed';
    Object.assign(window, { checkCalls: calls, setCheckReason: (value: string) => { reason = value; }, polyforgeLauncher: {
      dark: false, onTheme: noop, onStatus: noop, onLocalOp: noop, onWorkstations: noop,
      workstations: async () => [{ id: 'r-box', local: false, name: 'box', origin: 'https://203.0.113.31:8443',
        current: false, status: 'offline', offlineReason: 'disconnected' }],
      refreshWorkstations: async () => [], openWorkstation: async () => ({ ok: true }), manageWorkstation: async () => null,
      removeWorkstation: async () => ({ ok: true }), editWorkstation: async () => ({ ok: true }), localAction: async () => ({ ok: true }),
      nativeSetup: {
        identity: async () => ({}), connect: async () => ({ ok: false, code: 'not-found', message: 'x' }), close: async () => {},
        action: async () => ({ ok: true }),
        check: async (hostId: string, input: { action: string }) => {
          calls.push([hostId, input]);
          if (input.action === 'close') return { ok: true };
          return { ok: false, code: 'remote-failed', reason,
            message: reason === 'root-install' ? '这台主机由 root 安装，请用 root 登录' : '主机尚未安装或当前版本无效。' };
        },
      },
    } });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  await page.getByRole('button', { name: 'box 的更多操作' }).click();
  await page.getByRole('menuitem', { name: '检查', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '检查 box' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('这台服务器上没有安装主机');
  await expect(dialog.getByLabel('服务器地址')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '启动', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: '重新检查', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (Reflect.get(window, 'checkCalls') as unknown[]).length)).toBe(2);
  await expect(dialog).toContainText('这台服务器上没有安装主机');
  await dialog.getByLabel('关闭').click();
  await expect(dialog).toHaveCount(0);
  // An ordinary account over a root install gets its own sentence rather than 尚未安装.
  await page.evaluate(() => (window as unknown as { setCheckReason(value: string): void }).setCheckReason('root-install'));
  await page.getByRole('button', { name: 'box 的更多操作' }).click();
  await page.getByRole('menuitem', { name: '检查', exact: true }).click();
  const rootInstall = page.getByRole('dialog', { name: '检查 box' });
  await expect(rootInstall).toContainText('这台主机由 root 安装');
  await expect(rootInstall).toContainText('请用 root 登录后再检查。');
  await expect(rootInstall.getByLabel('服务器地址')).toHaveCount(0);
  await expect(rootInstall.getByRole('button', { name: '启动', exact: true })).toHaveCount(0);
  await rootInstall.getByLabel('关闭').click();
  await expect(rootInstall).toHaveCount(0);
});

test('the check window gives each state its verdict, mark and action, and the keyboard walks its logs', async ({ page }) => {
  await page.addInitScript(() => {
    const noop = () => {};
    let reply: () => unknown = () => new Promise(noop);
    const hour = 3_600_000;
    const since = (ago: number) => new Date(Date.now() - ago).toISOString();
    const up = { v: 1, account: 'root', installed: true, current: '0.3.0-rc.5', hold: false, hostOp: null,
      supervisor: { running: true, pid: 100, startedAt: since(51 * hour), version: '0.3.0-rc.5' },
      services: { aihub: { running: true, pid: 102, startedAt: since(51 * hour) }, station: { running: true, pid: 101, startedAt: since(2 * hour) } },
      ports: { page: { port: 8443, listening: true }, preview: { port: 8444, listening: true }, aihub: { port: 8420, listening: true } },
      logs: { supervisor: 'supervisor tail', station: 'station tail', aihub: 'aihub tail' } };
    const row = (id: string, status: string) => ({ id, local: false, name: id, origin: 'https://203.0.113.33:8443', current: false, status });
    Object.assign(window, { hostUp: up, setReply: (next: unknown) => { reply = () => next; }, polyforgeLauncher: {
      dark: false, onTheme: noop, onStatus: noop, onLocalOp: noop, onWorkstations: noop,
      workstations: async () => [row('near', 'online'), row('far', 'offline')],
      refreshWorkstations: async () => [], openWorkstation: async () => ({ ok: true }),
      manageWorkstation: async () => ({ host: '203.0.113.33', port: 22, user: 'root' }),
      removeWorkstation: async () => ({ ok: true }), editWorkstation: async () => ({ ok: true }), localAction: async () => ({ ok: true }),
      nativeSetup: {
        identity: async () => ({}), connect: async () => ({ ok: false, code: 'not-found', message: 'x' }), close: async () => {},
        action: async () => ({ ok: true }),
        check: async (_id: string, input: { action: string }) => input.action === 'close' ? { ok: true } : reply(),
      },
    } });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  type State = Record<string, unknown>;
  const answer = (value: unknown) => page.evaluate(next => (Reflect.get(window, 'setReply') as (value: unknown) => void)(next), value);
  const up = await page.evaluate(() => Reflect.get(window, 'hostUp') as State & { services: State; ports: State });
  const open = async (name: string) => {
    await page.getByRole('button', { name: `${name} 的更多操作` }).click();
    await page.getByRole('menuitem', { name: '检查', exact: true }).click();
    return page.getByRole('dialog', { name: `检查 ${name}` });
  };
  const near = await open('near');
  const verdict = near.locator('.host-check-verdict');
  const marks = near.locator('.host-check-rows > li');
  // Checking: the window is there at once, its verdict and every row spinning.
  await expect(verdict).toContainText('正在通过 SSH 连接 root@203.0.113.33');
  await expect(near.locator('[data-status="checking"]')).toHaveCount(5);
  await near.getByRole('button', { name: '取消', exact: true }).click();
  await expect(near).toHaveCount(0);
  await answer({ ok: true, status: up });
  await open('near');
  await expect(verdict).toHaveText('✓主机运行正常版本 0.3.0-rc.5 · 已运行 2 天 3 小时');
  await expect(marks).toHaveText(['✓看管进程运行中2 天 3 小时', '✓主机服务运行中2 小时 0 分', '✓AIHub运行中2 天 3 小时', '✓端口页面 8443预览 8444AIHub 8420']);
  await expect(near.getByRole('contentinfo')).toContainText('刚刚检查过');
  const op = (ownerAlive: boolean) => ({ id: 'op-1', kind: 'upgrade', phase: 'running', step: 'snapshot', attempt: 1, client: 'desktop', ownerAlive });
  const down = { running: false }, shut = { port: 8443, listening: false };
  const states: [State, string, string, string[]][] = [
    [{ installed: false, current: null }, 'unfinished', '这台服务器上没有安装主机root@203.0.113.33 上没有找到可用的主机版本。', []],
    [{ hostOp: op(true) }, 'warn', '主机正在执行升级进行到「保存数据快照」这一步，由 desktop 发起。完成之前不能启动。', ['管理主机']],
    [{ hostOp: op(false) }, 'warn', '上次升级没有完成停在「保存数据快照」这一步。处理完之前不能启动。', ['管理主机']],
    [{ hold: true }, 'warn', '主机已暂停暂停期间不能启动，请到「管理主机」处理。', ['管理主机']],
    [{ supervisor: down }, 'fail', '主机没有运行可能是服务器重启过。点「启动」，大约半分钟。', ['启动']],
    [{ services: { ...up.services, station: down }, ports: { ...up.ports, page: shut }, stationIssue: 'pf daemon: port 8443 is taken' }, 'fail',
      '主机服务起不来pf daemon: port 8443 is taken', ['管理主机']],
    [{ services: { ...up.services, aihub: down } }, 'fail', '主机服务起不来原因见下面的日志。', ['管理主机']],
  ];
  for (const [state, mark, text, buttons] of states) {
    await answer({ ok: true, status: { ...up, ...state } });
    await near.getByRole('button', { name: '重新检查', exact: true }).click();
    await expect(verdict.getByRole('status')).toHaveText(text);
    await expect(verdict).toHaveAttribute('data-status', mark);
    await expect(verdict.getByRole('button')).toHaveText(buttons);
  }
  // Services down opens the log of the one that failed; ← and → go through the three.
  await expect(near.getByRole('tabpanel')).toHaveText('aihub tail');
  await expect(marks.nth(2)).toHaveText('✗AIHub没有运行');
  await near.getByRole('tab', { name: 'AIHub' }).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(near.getByRole('tab', { name: '主机服务' })).toBeFocused();
  await expect(near.getByRole('tabpanel')).toHaveText('station tail');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(near.getByRole('tabpanel')).toHaveText('supervisor tail');
  await page.keyboard.press('Escape');
  await expect(near).toHaveCount(0);
  // A second check that fails takes the first one's verdict away.
  await answer({ ok: true, status: up });
  await open('near');
  await expect(verdict).toContainText('主机运行正常');
  await answer({ ok: false, code: 'auth-rejected', message: '服务器拒绝了登录。' });
  await near.getByRole('button', { name: '重新检查', exact: true }).click();
  await expect(verdict).toHaveText('–需要登录服务器才能检查服务器拒绝了登录。');
  await page.keyboard.press('Escape');
  // A login that failed says why above the login panel.
  await answer({ ok: false, code: 'auth-rejected', message: '服务器拒绝了登录。' });
  await open('near');
  await expect(verdict).toHaveText('–需要登录服务器才能检查服务器拒绝了登录。');
  await expect(near.getByLabel('服务器地址')).toHaveValue('203.0.113.33');
  await page.keyboard.press('Escape');
  // Everything runs, but the row that opened the window is offline.
  await answer({ ok: true, status: up });
  const far = await open('far');
  await expect(far.locator('.host-check-verdict')).toHaveText('!主机正常，但从这里连不上请检查网络，并在服务器的防火墙放行 8443 和 8444 端口。');
});

test('the check window prefills the saved SSH target and shows the port-aware host-key command', async ({ page }) => {
  await page.addInitScript(() => {
    const noop = () => {};
    const calls: unknown[] = [];
    Object.assign(window, { rowCalls: calls, polyforgeLauncher: {
      dark: false, onTheme: noop, onStatus: noop, onLocalOp: noop, onWorkstations: noop,
      workstations: async () => [{ id: 'r-box', local: false, name: 'box', origin: 'https://203.0.113.32:8443',
        current: false, status: 'offline', offlineReason: 'disconnected' }],
      refreshWorkstations: async () => [], openWorkstation: async () => ({ ok: true }),
      manageWorkstation: async (id: string) => { calls.push(['manage', id]); return { host: '203.0.113.32', port: 22022, user: 'root' }; },
      removeWorkstation: async () => ({ ok: true }), editWorkstation: async () => ({ ok: true }), localAction: async () => ({ ok: true }),
      nativeSetup: {
        identity: async () => ({}),
        connect: async (input: unknown) => {
          calls.push(input);
          return { ok: false, code: 'host-unknown', hostKey: { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:fixture' }, message: '请核对指纹' };
        },
        close: async () => {},
        action: async () => ({ ok: true }),
        check: async (_hostId: string, input: { action: string }) => input.action === 'close'
          ? { ok: true } : { ok: false, code: 'not-found', message: 'SSH 会话已结束，请重新登录。' },
      },
    } });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  await page.getByRole('button', { name: 'box 的更多操作' }).click();
  await page.getByRole('menuitem', { name: '检查', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '检查 box' });
  await expect(dialog.getByLabel('服务器地址')).toHaveValue('203.0.113.32');
  await expect(dialog.getByLabel('SSH 端口')).toHaveValue('22022');
  await expect(dialog.getByLabel('登录账户')).toHaveValue('root');
  await dialog.getByRole('button', { name: '登录并检查' }).click();
  await expect(dialog.getByText('首次连接 203.0.113.32:22022')).toBeVisible();
  await expect(dialog.getByText('ssh-keyscan -p 22022 -t ed25519 localhost 2>/dev/null | ssh-keygen -lf -')).toBeVisible();
  await expect(dialog.getByText('经端口映射时请用服务器上 sshd 的端口。')).toBeVisible();
  const connect = await page.evaluate(() => (Reflect.get(window, 'rowCalls') as unknown[])
    .find(entry => typeof entry === 'object' && entry !== null && 'attempt' in entry));
  expect(connect).not.toHaveProperty('savedHostId');
});

test('the launcher mounts each dialog once while open and returns focus to its trigger on close', async ({ page }) => {
  await page.addInitScript(() => {
    const noop = () => {};
    const hostStatus = {
      v: 1, account: 'root', installed: true, current: '0.3.0-rc.5', hold: false, hostOp: null,
      supervisor: { running: false },
      services: { aihub: { running: false }, station: { running: false } },
      ports: { page: { port: 8443, listening: false }, preview: { port: 8444, listening: false }, aihub: { port: 8420, listening: false } },
      logs: { supervisor: '', station: '', aihub: '' },
    };
    Object.assign(window, { polyforgeLauncher: {
      dark: false, onTheme: noop, onStatus: noop, onLocalOp: noop, onWorkstations: noop,
      workstations: async () => [{ id: 'r-box', local: false, name: 'box', origin: 'https://203.0.113.40:8443', current: false,
        status: 'offline', offlineReason: 'auth-expired' }],
      manageWorkstation: async () => ({ host: '203.0.113.40', port: 22, user: 'root' }),
      refreshWorkstations: async () => [], openWorkstation: async () => ({ ok: true }),
      removeWorkstation: async () => ({ ok: true }), editWorkstation: async () => ({ ok: true }), localAction: async () => ({ ok: true }),
      nativeSetup: {
        identity: async () => ({ publicKey: 'ssh-ed25519 fixture', fingerprint: 'SHA256:key', appendCommand: 'echo key' }),
        connect: async () => ({ ok: false, code: 'not-found', message: 'fixture' }),
        close: async () => {},
        action: async (_id: string, input: { action: string }) => {
          if (input.action === 'poll') return { ok: true, progress: null };
          if (input.action === 'status') return { ok: true, status: hostStatus };
          if (input.action === 'check') return { ok: true, check: { mode: 'connect', checks: [], versions: [] } };
          if (input.action === 'check-uninstall') return { ok: true, manage: { version: '0.3.0-rc.5', hostname: 'box', snapshots: [] } };
          return { ok: true, progress: null };
        },
        check: async (_id: string, input: { action: string }) => input.action === 'close'
          ? { ok: true } : { ok: true, status: hostStatus },
      },
    } });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  const clickAgain = (selector: string) => page.evaluate(value => {
    document.querySelector<HTMLButtonElement>(value)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }, selector);

  // The main SSH entry: a second click while the wizard is open mounts no second container, and closing restores focus.
  const setup = page.locator('#native-setup');
  await setup.click();
  const wizard = page.getByRole('dialog', { name: '添加远程主机' });
  await expect(wizard).toBeVisible();
  await expect(setup).not.toHaveAttribute('data-busy', 'true');
  await clickAgain('#native-setup');
  await expect(page.locator('#native-setup-dialog')).toHaveCount(1);
  await expect(page.getByRole('dialog', { name: '添加远程主机' })).toHaveCount(1);
  await wizard.getByLabel('关闭').click();
  await expect(wizard).toHaveCount(0);
  await expect(page.locator('#native-setup-dialog')).toHaveCount(0);
  await expect(setup).toBeFocused();

  // A saved row's 检查 and 管理（SSH） repaint one container each, then hand focus back to the row button.
  const row = page.locator('#hosts li').filter({ hasText: 'box' });
  const check = row.getByRole('button', { name: '检查', exact: true });
  await check.click();
  const checkDialog = page.getByRole('dialog', { name: '检查 box' });
  await expect(checkDialog).toBeVisible();
  await expect(check).not.toHaveAttribute('data-busy', 'true');
  await check.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await expect(page.locator('#native-check-dialog')).toHaveCount(1);
  await expect(page.getByRole('dialog', { name: '检查 box' })).toHaveCount(1);
  await checkDialog.getByLabel('关闭').click();
  await expect(checkDialog).toHaveCount(0);
  await expect(page.locator('#native-check-dialog')).toHaveCount(0);
  await expect(check).toBeFocused();

  const manage = row.getByRole('button', { name: '管理（SSH）' });
  await manage.focus();
  await manage.press('Enter');
  const manageDialog = page.getByRole('dialog', { name: '管理 box' });
  await expect(manageDialog).toBeVisible();
  await expect(manage).not.toHaveAttribute('data-busy', 'true');
  await manage.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await expect(page.locator('#native-manage-dialog')).toHaveCount(1);
  await expect(page.getByRole('dialog', { name: '管理 box' })).toHaveCount(1);
  await manageDialog.getByLabel('关闭').click();
  await expect(manageDialog).toHaveCount(0);
  await expect(page.locator('#native-manage-dialog')).toHaveCount(0);
  await expect(manage).toBeFocused();
});
