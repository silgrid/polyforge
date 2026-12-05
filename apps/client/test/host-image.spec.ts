// carries: apps/client/src/renderer/settings/SettingsHostImage.tsx, apps/client/src/renderer/settings/host-image-client.ts, apps/client/src/renderer/settings/SettingsWorkstations.tsx, apps/client/src/renderer/settings/SettingsVersionPopover.tsx, apps/client/src/renderer/App.tsx, apps/client/src/shared/workstation-copy.ts
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page, Route, TestInfo } from '@playwright/test';
import type { ImageUpgradeJob } from '../src/shared/client-app-bridge.ts';
import { WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';
import { imageUpgradeCommand } from '../src/shared/workstation-install.ts';

// The two-layer update (owner 2026-12-03). Settings → 主机 → 此主机 →「镜像版本」 is the image (GET /api/host/image and
// /api/host/image/check, scripted here), with its own 「检查镜像更新」 and, on a Linux host with a saved SSH target, 「升级镜像」
// through a fake polyforgeClient.remoteInstall image upgrade job (IMGUPD2: the Mac main process owns it, one per host;
// the fake keeps it in sessionStorage so it outlives a reload as the main process's does); this Mac's own host checks the
// channel's arm64 base and 「升级镜像」 hands it to the Mac app (MACSPLIT, dev.31: the local bridge's upgradeImage), while
// in an app before dev.31 it has no check (owner Q11: the app menu's 「检查更新…」 updates it). The rail's version is the
// Bundle: a Bundle that needs a newer image says 「需要先更新镜像」 and opens the image row.

type Row = { id: string; local: boolean; name: string; origin: string; current: boolean; status: string };
type Call = [string, ...unknown[]];
const { image: copy } = WORKSTATION_COPY;

const office: Row = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: 'https://office.example.com:8443', current: true, status: 'online' };
const localRow: Row = { id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', current: true, status: 'online' };
const target = { host: 'office.example.com', port: 22, user: 'root' };
const container = 'a'.repeat(64);
const installer = { url: 'https://dl.example.com/channels/dev/installer/polyforge-host-installer-v0.3.0-dev.27.tar.gz', sha256: 'ab'.repeat(32),
  file: 'polyforge-host-installer-v0.3.0-dev.27.tar.gz', size: 29120 };

const linux = { platform: 'linux', dataDir: '/srv/polyforge/data' } as const;
const mImage = { kind: 'base', version: '0.3.0-dev.26', level: 1, platform: 'linux/amd64', stage0: 1 } as const;
const legacy = { kind: 'legacy', version: '0.3.0-dev.25' } as const;
const latest = (extra: object = {}) => ({ version: '0.3.0-dev.27', release: '0.3.0-dev.27', level: 1, stage0: 1, security: false, published: '2026-12-03T00:00:00Z', installer, ...extra });

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const versionPanel = (page: Page) => page.getByRole('dialog', { name: 'Bundle 版本', exact: true });
const card = (page: Page) => settings(page).getByRole('region', { name: '版本', exact: true });
const imageGroup = (page: Page) => settings(page).getByRole('group', { name: '镜像版本' });
const imageValue = (page: Page) => card(page).locator('#pf-settings-host-image');
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __fakeCalls: Call[] }).__fakeCalls);
const named = async (page: Page, name: string) => (await calls(page)).filter(call => call[0] === name).map(call => call.slice(1));
const setResults = (page: Page, results: Record<string, unknown>) =>
  page.evaluate(next => { Object.assign((window as unknown as { __fakeResults: object }).__fakeResults, next); }, results);
/** What the main process does to the host's job meanwhile (a change notice follows); the page may be closed or reloading. */
const jobChange = (page: Page, change: Partial<ImageUpgradeJob> & { addLines?: string[] }) =>
  page.evaluate(value => (window as unknown as { __jobChange: (change: unknown) => void }).__jobChange(value), change);
/** The fake main process's job of the office host. */
const mainJob = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem('fake-image-jobs') ?? '{}')['r-0123456789abcdef'] ?? null);

/** The Mac app's bridges in the page: its host list, SSH install (with upgradeImage unless `noUpgrade`) and the local page's. */
async function fakeApp(page: Page, { rows, targets = {}, noUpgrade = false, local }: {
  rows: Row[]; targets?: Record<string, unknown>; noUpgrade?: boolean; local?: { checkAppUpdate?: boolean; upgradeImage?: boolean };
}) {
  await page.addInitScript(({ rows, targets, noUpgrade, local, container }) => {
    const win = window as unknown as Record<string, unknown>;
    const calls: unknown[][] = [];
    const listeners = new Set<(event: unknown) => void>();
    const results: Record<string, unknown> = {};
    win.__fakeCalls = calls;
    win.__fakeResults = results;
    // The main process's image upgrade jobs, by host: kept across reloads, as the app keeps them.
    const jobListeners = new Set<(host: string, job: unknown) => void>();
    const jobs = (): Record<string, Record<string, unknown>> => JSON.parse(sessionStorage.getItem('fake-image-jobs') ?? '{}');
    const saveJob = (host: string, job: Record<string, unknown> | null) => {
      const all = jobs();
      if (job) all[host] = job; else delete all[host];
      sessionStorage.setItem('fake-image-jobs', JSON.stringify(all));
      for (const listener of jobListeners) listener(host, job);
    };
    win.__jobChange = ({ addLines, ...change }: { addLines?: string[] } & Record<string, unknown>) => {
      const host = 'r-0123456789abcdef';
      const job = jobs()[host];
      saveJob(host, { ...job, ...change, lines: [...(job.lines as string[]), ...(addLines ?? [])].slice(-200) });
    };
    const record = (name: string, ...args: unknown[]) => { calls.push([name, ...args]); };
    const next = (name: string, fallback: unknown) => {
      const value = results[name];
      if (Array.isArray(value)) return value.length ? value.shift() : fallback;
      return value ?? fallback;
    };
    const remoteInstall: Record<string, unknown> = {
      identity: async () => ({}),
      targets: async () => { record('targets'); return targets; },
      connect: async (input: unknown) => { record('connect', input); return next('connect', { ok: true, session: 's-1', hostKey: {}, keyAdded: false }); },
      hosts: async (session: string) => {
        record('hosts', session);
        return next('hosts', { ok: true, facts: { system: 'Ubuntu', cpus: 8, memoryMiB: 32768 }, hosts: [
          { container, origin: 'https://office.example.com:8443', dataDir: '/srv/polyforge/data', storage: 'directories', state: 'running', compare: 'unknown' }] });
      },
      precheck: async () => ({ ok: false }), installDocker: async () => ({ ok: false }), connectExisting: async () => ({ ok: false }),
      startExisting: async () => ({ ok: false }), install: async () => ({ ok: false }), cancel: async () => {}, updateResources: async () => ({ ok: false }),
      onEvent: (listener: (event: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      close: async (session: string) => { record('close', session); },
      ...(!noUpgrade && {
        startImageUpgrade: async (host: string) => {
          record('startImageUpgrade', host);
          const refused = next('startImageUpgrade', null);
          if (refused) return refused;
          const job = jobs()[host];
          if (job && !job.result) return { ok: true, job, attached: true };
          const fresh = { host, phase: 'connect', lines: [], started: Date.now() };
          record('launch', host);
          saveJob(host, fresh);
          return { ok: true, job: fresh, attached: false };
        },
        imageUpgradeJob: async (host: string) => { record('imageUpgradeJob', host); return jobs()[host] ?? null; },
        dismissImageUpgrade: async (host: string) => {
          record('dismissImageUpgrade', host);
          if (jobs()[host]?.result) saveJob(host, null);
        },
        onImageUpgrade: (listener: (host: string, job: unknown) => void) => {
          jobListeners.add(listener);
          return () => { jobListeners.delete(listener); };
        },
      }),
    };
    win.polyforgeClient = {
      setThemeSource() {},
      workstations: {
        list: async () => rows, refresh: async () => rows, onChange: () => () => {}, generateKey: async () => 'k',
        test: async () => ({ ok: true }), add: async () => ({ ok: true }), open: async () => ({ ok: true }), update: async () => ({ ok: true }),
        remove: async () => ({ ok: true }), signInAgain: async () => ({ ok: true }), installerSource: async () => null,
      },
      remoteInstall,
    };
    if (!local) return;
    win.polyforgeLocalWorkstation = {
      update: async () => {},
      ...(local.checkAppUpdate && { checkAppUpdate: async () => {
        record('checkAppUpdate');
        return next('checkAppUpdate', { status: 'latest', current: '0.3.0-dev.26' });
      } }),
      ...(local.upgradeImage && { upgradeImage: () => {
        record('upgradeImage');
        // The main process's upgrade runs on: the page shows that it started until it ends.
        return new Promise<void>(() => {});
      } }),
    };
  }, { rows, targets, noUpgrade, local, container });
}

/** The image routes, scripted: `view` answers GET /api/host/image, `check` each GET /api/host/image/check in turn. */
async function imageRoutes(page: Page, view: object | number, checks: (object | number)[] = []) {
  const asked: string[] = [];
  const answer = (route: Route, value: object | number) => typeof value === 'number'
    ? route.fulfill({ status: value, json: value === 502 ? { error: '无法连接更新频道，请稍后重试。', code: 'channel-unavailable' } : { error: 'Not found.' } })
    : route.fulfill({ json: value });
  await page.route('**/api/host/image', route => { asked.push(route.request().url()); return answer(route, view); });
  await page.route('**/api/host/image/check', route => {
    asked.push(route.request().url());
    return answer(route, checks.length > 1 ? checks.shift()! : checks[0] ?? 404);
  });
  return asked;
}

async function openHost(page: Page) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '此主机', exact: true }).click();
}

/** Light and dark screenshots; IMGUPD_SHOTS_DIR collects them for the hand-off. */
async function shoot(page: Page, info: TestInfo, name: string) {
  const dir = process.env.IMGUPD_SHOTS_DIR;
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: dir ? join(dir, `${name}-${scheme}.png`) : info.outputPath(`${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

test.use({ viewport: { width: 1280, height: 1000 } });

test('「镜像版本」 replaces 「主机版本」: base.json\'s version and base level, the Bundle beside it; a newer full release alone is no image update @host30', async ({ page }, info) => {
  // A remote host shown (this Mac's own host has no image check, Q11).
  await fakeApp(page, { rows: [{ ...localRow, current: false }, office] });
  const asked = await imageRoutes(page, { image: mImage, host: linux },
    [{ image: mImage, host: linux, latest: latest(), update: { available: false, reasons: [] }, bundle: { latest: '0.3.0-dev.27', requiredBase: 1, blocked: null } }]);
  await page.route('**/api/settings', route => route.fulfill({ json: { version: 'v0.3.0-dev.14', bundleVersion: '0.3.0-dev.26' } }));
  await openHost(page);
  await expect(card(page).locator('.pf-settings-row-label')).toContainText(['镜像版本', 'Bundle 版本']);
  await expect(card(page).getByText('主机版本')).toHaveCount(0);
  await expect(imageValue(page).locator('code')).toHaveText('0.3.0-dev.26 · base level 1 · 启动器 v1');
  await expect(card(page).locator('.pf-settings-row', { hasText: 'Bundle 版本' }).locator('code')).toHaveText('0.3.0-dev.26');
  // The image's 「检查镜像更新」 is a plain button (no popover), named apart from the Bundle's (K9): it checks the image only.
  const check = imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true });
  await expect(check).not.toHaveAttribute('aria-haspopup', 'dialog');
  await check.click();
  await expect(imageGroup(page).getByRole('status')).toHaveText('镜像已是最新（base level 1）');
  await expect(versionPanel(page)).toBeHidden();
  // Never a query string: the host refuses one (dev.26's banner read was lost so).
  expect(asked.every(url => !new URL(url).search)).toBe(true);
  expect(asked.map(url => new URL(url).pathname)).toEqual(['/api/host/image', '/api/host/image/check']);
  await shoot(page, info, 'image-latest');
});

test('a legacy dev.22–25 image: 「旧版镜像（…）」, and updating it is the migration', async ({ page }, info) => {
  await fakeApp(page, { rows: [office], targets: { [office.id]: target } });
  await imageRoutes(page, { image: legacy, host: linux },
    [{ image: legacy, host: linux, latest: latest({ version: '0.3.0-dev.26', release: '0.3.0-dev.26' }), update: { available: true, reasons: ['legacy'] }, bundle: null },
      // The new channel unreachable from the host: the migration is due all the same.
      { image: legacy, host: linux, latest: null, update: { available: true, reasons: ['legacy'] }, bundle: null,
        channelError: { code: 'channel-unavailable', message: '无法连接更新频道，请稍后重试。' } }]);
  await openHost(page);
  await expect(imageValue(page).locator('code')).toHaveText('旧版镜像（0.3.0-dev.25）');
  await imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true }).click();
  await expect(imageGroup(page).getByRole('status').first()).toHaveText('有新镜像可用（0.3.0-dev.26）');
  await expect(imageGroup(page)).toContainText(copy.reasons.legacy);
  await expect(imageGroup(page).getByRole('button', { name: '升级镜像', exact: true })).toBeVisible();
  await shoot(page, info, 'image-legacy');
  await imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true }).click();
  await expect(imageGroup(page).getByRole('status').first()).toHaveText('有新镜像可用');
  await expect(imageGroup(page)).toContainText('无法连接更新频道，请稍后重试。');
});

test('a higher base level that the newest Bundle requires; a Bundle that waits for an image not yet published; the channel unreachable; a host before the route', async ({ page }) => {
  await fakeApp(page, { rows: [office] });
  await imageRoutes(page, { image: mImage, host: linux }, [
    { image: mImage, host: linux, latest: latest({ version: '0.3.0-dev.40', release: '0.3.0-dev.40', level: 2 }), update: { available: true, reasons: ['base-level'] },
      bundle: { latest: '0.3.0-dev.40', requiredBase: 2, blocked: 'base-required' } },
    { image: mImage, host: linux, latest: latest(), update: { available: false, reasons: [] },
      bundle: { latest: '0.3.0-dev.40', requiredBase: 2, blocked: 'base-required' } },
    { image: mImage, host: linux, latest: latest({ security: true, stage0: 2 }), update: { available: true, reasons: ['stage0', 'security'] }, bundle: null },
    502, 404,
  ]);
  await openHost(page);
  const check = imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true });
  await check.click();
  await expect(imageGroup(page).getByRole('status').first()).toHaveText('有新镜像可用（0.3.0-dev.40）');
  await expect(imageGroup(page)).toContainText('新镜像的基础系统从 base level 1 升到 2。');
  await expect(imageGroup(page)).toContainText('Bundle 0.3.0-dev.40 需要 base level 2 的镜像。');
  await check.click();
  await expect(imageGroup(page).getByRole('status').first()).toHaveText('镜像已是最新（base level 1）');
  await expect(imageGroup(page)).toContainText(copy.bundleWaits('0.3.0-dev.40', 2));
  await check.click();
  await expect(imageGroup(page)).toContainText('新镜像带有新版启动器（stage 0 从 v1 升到 v2）。');
  await expect(imageGroup(page)).toContainText(copy.reasons.security);
  await check.click();
  await expect(imageGroup(page).getByRole('alert')).toHaveText('无法连接更新频道，请稍后重试。');
  await check.click();
  await expect(imageGroup(page).getByRole('alert')).toHaveText(copy.unsupported);
});

/** Opens Settings → 主机 again after a close (the dialog's 「关闭」 or Escape). */
async function reopenHost(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '此主机', exact: true }).click();
}
const steps = (page: Page) => imageGroup(page).getByRole('status', { name: '正在升级镜像…' });

test('one-click 「升级镜像」 over SSH: the confirmation says what stays, the steps follow the installer, then the page offers a reload @host30', async ({ page }, info) => {
  await fakeApp(page, { rows: [office], targets: { [office.id]: target } });
  await imageRoutes(page, { image: legacy, host: linux },
    [{ image: legacy, host: linux, latest: latest(), update: { available: true, reasons: ['legacy'] }, bundle: null }]);
  await openHost(page);
  await imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true }).click();
  await imageGroup(page).getByRole('button', { name: '升级镜像', exact: true }).click();
  const ask = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: '升级主机镜像？' }));
  await expect(ask).toBeVisible();
  // Three short points (what goes, whether it comes back); the steps and what stays under 「了解更多」.
  for (const line of copy.confirmBody) await expect(ask).toContainText(line);
  await expect(ask).toContainText('apt');
  await ask.getByText('了解更多', { exact: true }).click();
  await expect(ask).toContainText('已装的 Bundle');
  await expect(ask).toContainText('0.3.0-dev.27');
  await shoot(page, info, 'image-upgrade-confirm');
  // Cancel runs nothing.
  await ask.getByRole('button', { name: '取消', exact: true }).click();
  expect(await named(page, 'startImageUpgrade')).toEqual([]);
  await imageGroup(page).getByRole('button', { name: '升级镜像', exact: true }).click();
  await ask.getByRole('button', { name: '升级镜像', exact: true }).click();
  // The main process runs it for this host: the page opens no SSH session of its own for the upgrade.
  await expect.poll(() => named(page, 'startImageUpgrade')).toEqual([[office.id]]);
  await expect(steps(page)).toBeVisible();
  await expect(imageGroup(page)).toContainText(copy.connecting);
  await expect(imageGroup(page)).toContainText(copy.keepsRunning);
  await expect(imageGroup(page).getByRole('button', { name: '升级镜像', exact: true })).toHaveCount(0);
  await jobChange(page, { phase: 'download', version: '0.3.0-dev.27' });
  await expect(steps(page).locator('[aria-current="step"]')).toHaveText('下载并核对安装包');
  await jobChange(page, { phase: 'install', addLines: ['Downloading the host image polyforge-base-0.3.0-dev.27-amd64.tar.zst (133 MB, 10 connections)...'] });
  await expect(steps(page).locator('[aria-current="step"]')).toHaveText('下载并载入新镜像');
  await expect(imageGroup(page)).toContainText('正在下载主机镜像（133 MB）…');
  await jobChange(page, { addLines: ['Starting the host (waiting up to 300 s for its health check)...'] });
  await expect(steps(page).locator('[aria-current="step"]')).toHaveText('重启主机并等待健康检查');
  await shoot(page, info, 'image-upgrade-running');
  await jobChange(page, { result: { ok: true, version: '0.3.0-dev.27' }, finished: Date.now() });
  await expect(imageGroup(page).getByRole('status').last()).toContainText(copy.done('0.3.0-dev.27'));
  await expect(imageGroup(page).getByRole('button', { name: '重新加载页面', exact: true })).toBeVisible();
  await expect(imageGroup(page).getByRole('button', { name: '升级镜像', exact: true })).toHaveCount(0);
  await shoot(page, info, 'image-upgrade-done');
});

test('closing Settings keeps the upgrade: reopening shows its live progress, the outcome survives a reload until 「知道了」 @host30', async ({ page }, info) => {
  await fakeApp(page, { rows: [office], targets: { [office.id]: target } });
  await imageRoutes(page, { image: legacy, host: linux },
    [{ image: legacy, host: linux, latest: latest(), update: { available: true, reasons: ['legacy'] }, bundle: null }]);
  await openHost(page);
  await imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true }).click();
  await imageGroup(page).getByRole('button', { name: '升级镜像', exact: true }).click();
  await page.getByRole('button', { name: '升级镜像', exact: true }).last().click();
  await jobChange(page, { phase: 'download', version: '0.3.0-dev.27' });
  await expect(steps(page).locator('[aria-current="step"]')).toHaveText('下载并核对安装包');
  // Settings closed: the job runs on in the main process.
  await page.keyboard.press('Escape');
  await expect(settings(page)).toBeHidden();
  await jobChange(page, { phase: 'install', addLines: ['Starting the host (waiting up to 300 s for its health check)...'] });
  // Reopened, without checking again: the progress as it is now.
  await reopenHost(page);
  await expect(steps(page).locator('[aria-current="step"]')).toHaveText('重启主机并等待健康检查');
  await expect(imageGroup(page).getByRole('button', { name: '升级镜像', exact: true })).toHaveCount(0);
  // Live from here on.
  await jobChange(page, { addLines: ['The host did not become healthy on the new image (health-timeout); going back to the previous image 0123456789ab...'] });
  await expect(steps(page).locator('[aria-current="step"]')).toHaveText('重启主机并等待健康检查');
  // The window reloads mid-run: still the same job, still running.
  await page.reload();
  await reopenHost(page);
  await expect(steps(page)).toBeVisible();
  // The reloaded page asked the main process for the job; nothing new was launched.
  expect(await named(page, 'imageUpgradeJob')).toEqual([[office.id]]);
  expect((await mainJob(page)).started).toBeGreaterThan(0);
  await shoot(page, info, 'image-upgrade-reopened');
  // The installer exits 10 while Settings is closed again.
  await page.keyboard.press('Escape');
  const detail = 'install-workstation: the new host image abcdef012345 did not start (health-timeout); the host runs the previous image 0123456789ab again.';
  await jobChange(page, { result: { ok: false, code: 'rolled-back', message: '…', detail }, finished: Date.now() });
  await reopenHost(page);
  await expect(imageGroup(page).getByRole('alert').locator('p')).toHaveText(copy.rolledBack);
  // The outcome stays across a reload, until dismissed.
  await page.reload();
  await reopenHost(page);
  await expect(imageGroup(page).getByRole('alert').locator('p')).toHaveText(copy.rolledBack);
  await shoot(page, info, 'image-upgrade-kept');
  await imageGroup(page).getByRole('button', { name: copy.dismiss, exact: true }).click();
  await expect(imageGroup(page).getByRole('alert')).toHaveCount(0);
  expect(await mainJob(page)).toBeNull();
  await page.reload();
  await reopenHost(page);
  await expect(imageValue(page).locator('code')).toHaveText('旧版镜像（0.3.0-dev.25）');
  await expect(imageGroup(page).getByRole('alert')).toHaveCount(0);
  await expect(steps(page)).toHaveCount(0);
});

test('an HTTP host the installer moved to HTTPS (dev.31): the outcome says the app followed it, or how to follow it by hand @host30', async ({ page }, info) => {
  await fakeApp(page, { rows: [office], targets: { [office.id]: target } });
  await imageRoutes(page, { image: mImage, host: linux },
    [{ image: mImage, host: linux, latest: latest({ level: 2 }), update: { available: true, reasons: ['base-level'] }, bundle: null }]);
  await openHost(page);
  await imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true }).click();
  const run = async () => {
    await imageGroup(page).getByRole('button', { name: '升级镜像', exact: true }).click();
    await page.getByRole('button', { name: '升级镜像', exact: true }).last().click();
    await jobChange(page, { phase: 'install', version: '0.3.0-dev.27' });
  };
  await run();
  await jobChange(page, { moved: { origin: 'https://office.example.com:8080' } });
  await jobChange(page, { result: { ok: true, version: '0.3.0-dev.27' }, finished: Date.now() });
  await expect(imageGroup(page).getByRole('status').last()).toContainText(copy.done('0.3.0-dev.27'));
  await expect(imageGroup(page).getByRole('status').last()).toContainText(copy.moved('https://office.example.com:8080'));
  await expect(imageGroup(page).getByRole('alert')).toHaveCount(0);
  await shoot(page, info, 'image-upgrade-moved');
  // Gone back to the previous image, still moved, and the app could not follow: why, and the way that does.
  await page.evaluate(() => sessionStorage.removeItem('fake-image-jobs'));
  await page.reload();
  await reopenHost(page);
  await imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true }).click();
  await run();
  const reason = '没取回主机的 HTTPS 证书，未添加；确认 Caddy 在运行后重试。';
  await jobChange(page, { moved: { origin: 'https://office.example.com:8080', error: reason } });
  await jobChange(page, { result: { ok: false, code: 'rolled-back', message: '…' }, finished: Date.now() });
  await expect(imageGroup(page).getByRole('alert').locator('p').first()).toHaveText(copy.rolledBack);
  await expect(imageGroup(page)).toContainText(copy.movedFailed('https://office.example.com:8080', reason));
  await shoot(page, info, 'image-upgrade-moved-failed');
});

test('a second 「升级镜像」 while the host\'s job runs (started from another window) attaches to it instead of starting another', async ({ page }) => {
  await fakeApp(page, { rows: [office], targets: { [office.id]: target } });
  await imageRoutes(page, { image: mImage, host: linux },
    [{ image: mImage, host: linux, latest: latest({ level: 2 }), update: { available: true, reasons: ['base-level'] }, bundle: null }]);
  await openHost(page);
  await imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true }).click();
  await expect(imageGroup(page).getByRole('button', { name: '升级镜像', exact: true })).toBeVisible();
  // Another window started the job; this page's notice of it was missed (written behind the bridge's back).
  await page.evaluate(() => sessionStorage.setItem('fake-image-jobs', JSON.stringify({
    'r-0123456789abcdef': { host: 'r-0123456789abcdef', phase: 'install', version: '0.3.0-dev.27', started: 1, lines: ['Loading the host image into Docker...'] } })));
  await imageGroup(page).getByRole('button', { name: '升级镜像', exact: true }).click();
  await page.getByRole('button', { name: '升级镜像', exact: true }).last().click();
  await expect(imageGroup(page)).toContainText(copy.attached);
  await expect(steps(page).locator('[aria-current="step"]')).toHaveText('下载并载入新镜像');
  expect(await named(page, 'startImageUpgrade')).toEqual([[office.id]]);
  expect(await named(page, 'launch')).toEqual([]);
  // Its outcome arrives as for the page's own.
  await jobChange(page, { result: { ok: true, version: '0.3.0-dev.27' }, finished: Date.now() });
  await expect(imageGroup(page).getByRole('status').last()).toContainText(copy.done('0.3.0-dev.27'));
  await expect(imageGroup(page)).not.toContainText(copy.attached);
});

test('「升级镜像」 that rolled back (exit 10) or failed: why, with the installer\'s lines to copy; the host stays usable @host30', async ({ page, context }, info) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await fakeApp(page, { rows: [office], targets: { [office.id]: target } });
  await imageRoutes(page, { image: mImage, host: linux },
    [{ image: mImage, host: linux, latest: latest({ level: 2 }), update: { available: true, reasons: ['base-level'] }, bundle: null }]);
  await openHost(page);
  await imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true }).click();
  const run = async () => {
    const before = (await named(page, 'launch')).length;
    await imageGroup(page).getByRole('button', { name: '升级镜像', exact: true }).click();
    await page.getByRole('button', { name: '升级镜像', exact: true }).last().click();
    await expect.poll(async () => (await named(page, 'launch')).length).toBe(before + 1);
    await jobChange(page, { phase: 'install', version: '0.3.0-dev.27' });
  };
  await run();
  const detail = 'The host did not become healthy on the new image (health-timeout); going back to the previous image 0123456789ab...\n' +
    'install-workstation: the new host image abcdef012345 did not start (health-timeout); the host runs the previous image 0123456789ab again.';
  await jobChange(page, { result: { ok: false, code: 'rolled-back', message: '…', detail }, finished: Date.now() });
  await expect(imageGroup(page).getByRole('alert').locator('p')).toHaveText(copy.rolledBack);
  // The installer's lines under 「详情」, with 「复制」 (C5: one way for a failure's detail).
  await imageGroup(page).getByRole('alert').getByText('详情', { exact: true }).click();
  await imageGroup(page).getByRole('button', { name: '复制', exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${copy.rolledBack}\n${detail}`);
  await shoot(page, info, 'image-upgrade-rolled-back');
  // Retry after a failure: the button is there again, and the new job replaces the outcome.
  await run();
  await expect(imageGroup(page).getByRole('alert')).toHaveCount(0);
  await jobChange(page, { result: { ok: false, code: 'install-failed',
    message: '下载镜像失败，请检查服务器能否访问 dl.polyforge.silgrid.ai（需要代理时设置 https_proxy）。重试会接着已下载的部分继续。', detail: 'install-workstation: downloading the host image failed (http-403)' }, finished: Date.now() });
  await expect(imageGroup(page).getByRole('alert')).toContainText('下载镜像失败');
  await imageGroup(page).getByRole('alert').getByText('详情', { exact: true }).click();
  await imageGroup(page).getByRole('button', { name: '复制', exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('http-403');
  // A start the main process refuses before any job (the SSH target gone) says why.
  await imageGroup(page).getByRole('button', { name: copy.dismiss, exact: true }).click();
  await setResults(page, { startImageUpgrade: { ok: false, code: 'not-found', message: '找不到这个主机，它可能已被移除。' } });
  await imageGroup(page).getByRole('button', { name: '升级镜像', exact: true }).click();
  await page.getByRole('button', { name: '升级镜像', exact: true }).last().click();
  await expect(imageGroup(page).getByRole('alert')).toHaveText('找不到这个主机，它可能已被移除。');
});

test('without an SSH target (a host added by hand), an app without image upgrade jobs, or a browser: the command to run on the server', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const result = { image: mImage, host: linux, latest: latest({ level: 2 }), update: { available: true, reasons: ['base-level'] }, bundle: null };
  const command = imageUpgradeCommand({ installer, dataDir: '/srv/polyforge/data' });
  for (const setup of [{ rows: [office] }, { rows: [office], targets: { [office.id]: target }, noUpgrade: true }, undefined]) {
    if (setup) await fakeApp(page, setup);
    await imageRoutes(page, { image: mImage, host: linux }, [result]);
    await openHost(page);
    await imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true }).click();
    await expect(imageGroup(page).getByRole('button', { name: '升级镜像', exact: true })).toHaveCount(0);
    await expect(imageGroup(page).getByLabel(copy.manualTitle)).toHaveText(command);
    await imageGroup(page).getByRole('button', { name: '复制命令', exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);
    // An HTTPS host, or this browser's loopback page: nothing moves.
    await expect(imageGroup(page).getByRole('note')).toHaveCount(0);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
  // A host reached over plain HTTP on another address: the upgrade moves it to HTTPS (dev.31), said before it runs.
  await fakeApp(page, { rows: [{ ...office, origin: 'http://office.example.com:8080' }] });
  await imageRoutes(page, { image: mImage, host: linux }, [result]);
  await openHost(page);
  await imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true }).click();
  await expect(imageGroup(page).getByLabel(copy.manualTitle)).toHaveText(command);
  await expect(imageGroup(page).getByRole('note')).toHaveText(copy.manualMoves('https://office.example.com:8080'));
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  // The host did not say where its data is: a placeholder, and the hint says to replace it.
  await imageRoutes(page, { image: mImage, host: { platform: 'linux', dataDir: null } }, [{ ...result, host: { platform: 'linux', dataDir: null } }]);
  await openHost(page);
  await imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true }).click();
  await expect(imageGroup(page).getByLabel(copy.manualTitle)).toContainText("--data-dir '<安装时的数据目录>'");
  await expect(imageGroup(page)).toContainText(copy.manualPlaceholder);
});

test('this Mac\'s own host in an app before dev.31: no image check of its own; the row says the app menu\'s 「检查更新…」 updates it @host30', async ({ page }, info) => {
  await fakeApp(page, { rows: [localRow], local: { checkAppUpdate: true } });
  const asked = await imageRoutes(page, { image: { ...mImage, platform: 'linux/arm64' }, host: { platform: 'mac', dataDir: null } });
  await openHost(page);
  await expect(imageValue(page).locator('code')).toHaveText('0.3.0-dev.26 · base level 1 · 启动器 v1');
  // Owner Q11: the image ships in the app, so only the app menu updates it; the row has no button.
  await expect(imageValue(page).getByRole('button')).toHaveCount(0);
  await expect(card(page).locator('.pf-settings-row', { hasText: '镜像版本' })).toContainText(copy.macApp);
  expect(await named(page, 'checkAppUpdate')).toEqual([]);
  // The image check of the host is not asked: on this Mac the app carries the image.
  expect(asked.map(url => new URL(url).pathname)).toEqual(['/api/host/image']);
  await shoot(page, info, 'image-mac');
});

test('this Mac\'s own host (MACSPLIT): 「检查镜像更新」 reads the channel\'s arm64 base; 「升级镜像」 asks, then hands it to the Mac app @host30', async ({ page }, info) => {
  await fakeApp(page, { rows: [localRow], local: { upgradeImage: true } });
  const mac = { platform: 'mac', dataDir: null } as const;
  const arm = { ...mImage, platform: 'linux/arm64' };
  const fresh = { version: '0.3.0-dev.31', release: '0.3.0-dev.31', level: 2, stage0: 2, security: false, published: '2026-12-05T00:00:00Z' };
  const asked = await imageRoutes(page, { image: arm, host: mac }, [
    { image: arm, host: mac, latest: { ...fresh, level: 1, stage0: 1 }, update: { available: false, reasons: [] }, bundle: null },
    { image: arm, host: mac, latest: fresh, update: { available: true, reasons: ['base-level', 'stage0'] }, bundle: null },
  ]);
  await openHost(page);
  // The app downloads the image now: no 「检查更新…」 line, the row checks like any host.
  await expect(card(page).locator('.pf-settings-row', { hasText: '镜像版本' })).not.toContainText(copy.macApp);
  const check = imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true });
  await check.click();
  await expect(imageGroup(page).getByRole('status')).toHaveText(copy.latest(1));
  await expect(imageGroup(page).getByRole('button', { name: '升级镜像', exact: true })).toHaveCount(0);
  await check.click();
  await expect(imageGroup(page)).toContainText(copy.available('0.3.0-dev.31'));
  await expect(imageGroup(page)).not.toContainText(copy.macBrowser);
  await imageGroup(page).getByRole('button', { name: '升级镜像', exact: true }).click();
  const ask = page.getByRole('dialog', { name: copy.confirmTitle });
  for (const point of copy.confirmBody) await expect(ask).toContainText(point);
  await ask.getByText('了解更多').click();
  await expect(ask).toContainText(copy.localConfirmMore('0.3.0-dev.31')[0]);
  await shoot(page, info, 'image-mac-upgrade-confirm');
  expect(await named(page, 'upgradeImage')).toEqual([]);
  await ask.getByRole('button', { name: '升级镜像', exact: true }).click();
  await expect(imageGroup(page)).toContainText(copy.localStarted);
  expect(await named(page, 'upgradeImage')).toEqual([[]]);
  // Its own check: the host's route, not the Mac app's 「检查更新…」.
  expect(asked.map(url => new URL(url).pathname)).toEqual(['/api/host/image', '/api/host/image/check', '/api/host/image/check']);
});

test('a Mac host\'s page in a browser: an image update says where the Mac app upgrades it @host30', async ({ page }) => {
  const mac = { platform: 'mac', dataDir: null } as const;
  const arm = { ...mImage, platform: 'linux/arm64' };
  await imageRoutes(page, { image: arm, host: mac }, [{ image: arm, host: mac, latest: { version: '0.3.0-dev.31', release: '0.3.0-dev.31',
    level: 2, stage0: 2, security: false, published: '2026-12-05T00:00:00Z' }, update: { available: true, reasons: ['base-level'] }, bundle: null }]);
  await openHost(page);
  await imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true }).click();
  await expect(imageGroup(page)).toContainText(copy.macBrowser);
  await expect(imageGroup(page).getByRole('button', { name: '升级镜像', exact: true })).toHaveCount(0);
});

test('the rail\'s version is the Bundle: 「更新」 when it fits; 「需要先更新镜像」 opens Settings → 主机 at 「镜像版本」 @host30', async ({ page }, info) => {
  await fakeApp(page, { rows: [office] });
  await imageRoutes(page, { image: mImage, host: linux });
  await page.route('**/api/settings', route => route.fulfill({ json: { version: 'v0.3.0-dev.14', bundleVersion: '0.3.0-dev.26' } }));
  await page.route('**/api/settings/components', route => route.fulfill({ json: {
    kind: 'bundle', current: '0.3.0-dev.26', latest: '0.3.0-dev.27', upgradable: true } }));
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  const trigger = rail(page).getByRole('button', { name: 'Bundle 版本 0.3.0-dev.26', exact: true });
  await trigger.click();
  await expect(versionPanel(page).getByRole('status')).toHaveText('可更新到 0.3.0-dev.27');
  await expect(versionPanel(page).getByRole('button', { name: '更新到 0.3.0-dev.27', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.route('**/api/settings/components', route => route.fulfill({ json: {
    kind: 'bundle', current: '0.3.0-dev.26', latest: '0.3.0-dev.40', upgradable: false, blocked: 'base-required', requiredBase: 2,
    blockedMessage: '0.3.0-dev.40 需要 base level 2 的主机镜像，请先在 设置 → 常规 → 主机 →「镜像版本」更新镜像。' } }));
  await trigger.click();
  await expect(versionPanel(page).getByRole('status')).toHaveText('有新版本 0.3.0-dev.40，需要先更新镜像');
  await expect(versionPanel(page).getByRole('note')).toHaveText('需 base level 2 的镜像：先在「镜像版本」更新。');
  await expect(versionPanel(page).getByRole('button', { name: /^更新/ })).toHaveCount(0);
  await shoot(page, info, 'bundle-needs-image');
  await versionPanel(page).getByRole('button', { name: '前往镜像设置', exact: true }).click();
  await expect(settings(page)).toBeVisible();
  await expect(settings(page).locator('.pf-settings-page:not([hidden]) .pf-settings-page-head h2')).toHaveText('此主机已连接');
  await expect(imageValue(page).getByRole('button', { name: '检查镜像更新', exact: true })).toBeFocused();
  await expect(imageValue(page)).toBeInViewport();
});
