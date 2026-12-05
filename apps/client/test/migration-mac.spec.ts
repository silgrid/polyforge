// carries: apps/client/src/renderer/migration/*, apps/client/src/shared/migration-copy.ts, apps/client/src/renderer/App.tsx
// The 「数据迁移」 page in the Mac app (design lanes/D29/MIGX-DESIGN/design.md §1.1, R1): the targets are every host the
// app lists; another host than the page's is reached through the main process (CLIENT_MIGRATION.relay, faked here in the
// page and answered by the fixture as that host: /__fixture/relay/<id>/api/migrations…), never by the page itself. A
// saved host logs in by itself (connectSaved), the kit is saved through the app (saveKit), the history merges every
// reachable host and names the ones it cannot reach, 「打开对话」 of another host switches the window to it, and the
// Mac's own Docker containers go to this Mac's host only, the app pumping the bytes (pumpLocal), again through 「继续」
// after the app quit. Desktop 1440.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { MIGRATION_COPY as copy } from '../src/shared/migration-copy.ts';

const shots = process.env.PF_MIGX_SHOTS;
type Row = { id: string; local: boolean; name: string; origin: string; current: boolean; status: string };
type Call = [string, ...unknown[]];
const local: Row = { id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', current: true, status: 'online' };
const office: Row = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: 'https://office.example.com:8443', current: false, status: 'online' };
const lab: Row = { id: 'r-fedcba9876543210', local: false, name: '实验室', origin: 'http://lab.example.com:30141', current: false, status: 'online' };
const officeTarget = { host: '10.0.0.5', port: 22, user: 'root' };
const packageName = 'pf-v02-export-20261204T010203Z-1a2b3c4d.tar.gz';
const localContainer = 'd0c4e7'.padEnd(64, '0');

const panel = (page: Page) => page.getByRole('main', { name: '数据迁移' });
const step = (page: Page, name: string) => panel(page).getByRole('region', { name });
/** The page as shown never says 工作站, 客户端, 宿主机 or Cell (design §8; the release's bundle check refuses a page that does). */
const plainWords = async (page: Page) => expect(await panel(page).textContent()).not.toMatch(/工作站|客户端|宿主机|Cell/);
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __fakeCalls: Call[] }).__fakeCalls);
const named = async (page: Page, name: string) => (await calls(page)).filter(call => call[0] === name).map(call => call.slice(1));
type Request = { host: string; method: string; path: string; body: unknown };
async function requests(page: Page): Promise<Request[]> {
  return (await (await page.request.get('/__fixture/migrations')).json()).requests;
}

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
}

/**
 * The Mac app's bridges in the page: the host list, the saved SSH targets and CLIENT_MIGRATION. relay answers through
 * the fixture as the named host (`unreachable` ids answer as the main process does when it cannot reach one);
 * connectSaved creates the job and logs in with the app key; the local Docker calls answer one engine, one container
 * and one package (`noSha`: without the .sha256 beside it); `slowCreate` hosts take a new job but the main process gives
 * up waiting (timeout); installKit fails once with `installFails` and is absent with `noInstallKit` (a Mac app of dev.29);
 * every call is recorded in window.__fakeCalls.
 */
async function fakeApp(page: Page, rows: Row[], unreachable: string[] = [],
  { noSha = false, slowCreate = [] as string[], installFails = false, noInstallKit = false } = {}) {
  await page.addInitScript(({ rows, targets, unreachable, packageName, localContainer, noSha, slowCreate, installFails, noInstallKit }) => {
    const win = window as unknown as Record<string, unknown>;
    const calls: unknown[][] = [];
    win.__fakeCalls = calls;
    const record = (name: string, ...args: unknown[]) => { calls.push([name, ...args]); };
    const relay = async (hostId: string, request: { method: string; path: string; body?: unknown }) => {
      record('relay', hostId, request);
      if (unreachable.includes(hostId)) return { ok: false, code: 'unreachable' };
      const response = await fetch(`/__fixture/relay/${hostId}${request.path}`, { method: request.method,
        ...(request.body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(request.body) }) });
      if (slowCreate.includes(hostId) && request.method === 'POST' && request.path === '/api/migrations') return { ok: false, code: 'timeout' };
      return { ok: true, status: response.status, body: await response.json() };
    };
    const ownRequest = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
      return { ok: true, status: response.status, body: await response.json() };
    };
    const current = rows.find(row => row.current)!;
    win.polyforgeClient = {
      setThemeSource() {},
      workstations: {
        list: async () => rows, refresh: async () => rows, onChange: () => () => {}, generateKey: async () => 'k',
        test: async () => ({ ok: true }), add: async () => ({ ok: true, id: 'r-1111111111111111' }),
        open: async (id: string) => { record('open', id); return { ok: true }; }, update: async () => ({ ok: true }),
        remove: async () => ({ ok: true }), signInAgain: async () => ({ ok: true }), installerSource: async () => null,
      },
      remoteInstall: { targets: async () => targets },
      migration: {
        relay,
        connectSaved: async (input: { target: string; source: string; workspace: string }) => {
          record('connectSaved', input);
          const send = (method: string, path: string, body?: unknown) =>
            input.target === current.id ? ownRequest(method, path, body) : relay(input.target, { method, path, body });
          const target = (targets as Record<string, { host: string; port: number; user: string }>)[input.source];
          const name = rows.find(row => row.id === input.source)!.name;
          const created = await send('POST', '/api/migrations', { workspace: input.workspace, source: { kind: 'ssh', ...target,
            label: name, knownHost: `${target.host} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKey` } });
          if (!created.ok || created.status !== 200) return { ok: false, code: 'host-error', status: created.status, body: created.body };
          const id = (created.body as { job: { id: string } }).job.id;
          const signed = await send('POST', `/api/migrations/${id}/login`, { method: 'installed', confirmHostKey: true });
          return { ok: true, job: (signed.body as { job: unknown }).job };
        },
        removeKey: async (input: unknown) => { record('removeKey', input); return { ok: true }; },
        saveKit: async (hostId: string) => {
          record('saveKit', hostId);
          return { ok: true, file: '/Users/me/Downloads/pf-v02-export-kit-3e43dcb3.tar.gz', sha256: '3e43dcb3'.repeat(8) };
        },
        localEngines: async () => {
          record('localEngines');
          return { ok: true, engines: [{ id: 'docker-desktop', socket: '/Users/me/.docker/run/docker.sock', version: '27.3.1' }] };
        },
        localContainers: async (engine: string) => {
          record('localContainers', engine);
          return { ok: true, containers: [{ id: localContainer, name: 'polyforge-workstation', image: 'ghcr.io/silgrid/polyforge-workstation:v0.2.4',
            state: 'running', candidate: true }] };
        },
        localPackages: async (input: unknown) => {
          record('localPackages', input);
          return { ok: true, packages: [{ path: `/workspace/${packageName}`, size: 1_288_490_188, mtime: 1_764_810_123_000,
            ...(noSha ? {} : { sha256: '1a2b3c4d'.repeat(8) }) }] };
        },
        pumpLocal: async (input: unknown) => { record('pumpLocal', input); return { ok: true }; },
        // As the main process: stop the pump, then the cancel on this Mac's host, its answer as relay's.
        cancelLocal: async (jobId: string) => { record('cancelLocal', jobId); return ownRequest('POST', `/api/migrations/${jobId}/cancel`); },
        ...(noInstallKit ? {} : {
          installKit: async (input: unknown) => {
            record('installKit', input);
            if (installFails && calls.filter(call => call[0] === 'installKit').length === 1) {
              return { ok: false, code: 'install-failed', detail: "mkdir: cannot create directory '/root/.claude/skills': Permission denied" };
            }
            return { ok: true, installed: ['/root/.pi/agent/skills/export-v02', '/root/.claude/skills/export-v02'] };
          },
        }),
      },
    };
  }, { rows, targets: { [office.id]: officeTarget }, unreachable, packageName, localContainer, noSha, slowCreate, installFails, noInstallKit });
}

async function openSignedIn(page: Page, rows: Row[], migrations: Record<string, unknown>, unreachable: string[] = [],
  options: Parameters<typeof fakeApp>[3] = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { migrations } })).ok()).toBe(true);
  await fakeApp(page, rows, unreachable, options);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: copy.title, exact: true }).click();
  await expect(panel(page)).toBeVisible();
}

const officeHost = { [office.id]: { name: '办公室 Linux', workspaces: [{ path: '/workspace/proj', name: 'proj', free: 536_870_912_000 }] } };

test.use({ viewport: { width: 1440, height: 1000 } });

test('the Mac app moves a package to another host through the relay only: the saved host logs in by itself, the kit is saved by the app, 「打开对话」 switches to that host', async ({ page }) => {
  await openSignedIn(page, [local, office, { ...lab, status: 'offline' }], { hosts: officeHost });
  const target = step(page, copy.steps.target);
  await expect(target.getByLabel(copy.target.host, { exact: true }).locator('option'))
    .toHaveText([copy.target.current, copy.target.option('办公室 Linux', true), copy.target.option('实验室', false)]);
  await expect(target).not.toContainText(copy.target.webOnly);
  await target.getByLabel(copy.target.host, { exact: true }).selectOption({ label: copy.target.option('办公室 Linux', true) });
  await expect(target.getByLabel(copy.target.workspace, { exact: true }).locator('option')).toHaveText(['proj']);
  await expect(target).toContainText(copy.target.free('500 GB'));

  // ① The target's kit, saved through the app's save panel.
  const exportStep = step(page, copy.steps.export);
  await expect(exportStep).toContainText(copy.export.from('办公室 Linux'));
  await exportStep.getByRole('button', { name: copy.export.download, exact: true }).click();
  await expect(exportStep).toContainText(copy.export.saved('/Users/me/Downloads/pf-v02-export-kit-3e43dcb3.tar.gz'));
  expect(await named(page, 'saveKit')).toEqual([[office.id]]);

  // ③ The Mac's own containers go to this Mac's host only; the saved host logs in with the app key.
  const source = step(page, copy.steps.source);
  await expect(source.getByLabel(copy.source.label, { exact: true }).locator('option', { hasText: copy.source.macLocal })).toHaveJSProperty('disabled', true);
  await expect(source).toContainText(copy.source.macLocalRemote);
  await source.getByLabel(copy.source.label, { exact: true }).selectOption({ label: copy.source.saved('办公室 Linux', 'root@10.0.0.5') });
  await expect(source).toContainText(`${copy.source.login}：${copy.source.auto}`);
  await source.getByRole('button', { name: copy.source.connect, exact: true }).click();
  await expect(source).toContainText(copy.source.signedIn('办公室 Linux'));
  expect(await named(page, 'connectSaved')).toEqual([[{ target: office.id, source: office.id, workspace: '/workspace/proj' }]]);
  await expect(source.getByRole('radio', { name: new RegExp(packageName) })).toBeChecked();
  // 「把导出工具装进这个容器」 goes to the office host through the relay too: that host runs it over its own ssh.
  await source.getByRole('button', { name: copy.kit.install, exact: true }).click();
  await expect(source.locator('.migration-kit-install').getByRole('status'))
    .toHaveText(copy.kit.installed('workstation-1', '/root/.pi/agent/skills/export-v02、/root/.claude/skills/export-v02'));
  expect(await named(page, 'installKit')).toEqual([]);
  await shoot(page, 'mac-1440-01-relay-source');
  await source.getByRole('button', { name: copy.source.start, exact: true }).click();

  // ④ ⑤ Polled through the relay; the import opens its conversation on that host.
  const transfer = step(page, copy.steps.transfer);
  await expect(transfer).toContainText(copy.transfer.sameHost);
  await expect(transfer).toContainText(copy.transfer.done, { timeout: 15_000 });
  const importStep = step(page, copy.steps.import);
  await importStep.getByRole('button', { name: copy.import.run, exact: true }).click();
  await expect(importStep).toContainText(copy.import.opened('办公室 Linux', '导入 v0.2 数据 · 1a2b3c4d'));
  await shoot(page, 'mac-1440-02-relay-imported');
  await plainWords(page);
  await importStep.getByRole('button', { name: copy.import.open, exact: true }).click();
  await expect.poll(() => named(page, 'open')).toEqual([[office.id]]);

  // Every request of this job went to the office host through the relay; the page's own host only listed its jobs.
  const seen = await requests(page);
  expect(seen.filter(row => row.host === 'self').map(row => `${row.method} ${row.path}`)).toEqual(
    expect.arrayContaining(['GET /api/migrations']));
  expect(seen.filter(row => row.host === 'self' && row.method !== 'GET')).toEqual([]);
  const relayed = (await named(page, 'relay')).filter(([host]) => host === office.id).map(([, request]) => request as { method: string; path: string });
  for (const action of ['/kit', '/start', '/import']) expect(relayed.some(request => request.method === 'POST' && request.path.endsWith(action))).toBe(true);
  expect(relayed.filter(request => request.method === 'GET' && /\/api\/migrations\/[0-9a-f]{16}$/.test(request.path)).length).toBeGreaterThanOrEqual(3);
  expect(seen.filter(row => row.host === office.id && row.method === 'POST').map(row => row.path.replace(/[0-9a-f]{16}/, '<id>'))).toEqual([
    '/api/migrations', '/api/migrations/<id>/login', '/api/migrations/<id>/kit', '/api/migrations/<id>/start', '/api/migrations/<id>/import']);
});

test('the history merges this host and every reachable one, newest first, and names a host the app cannot reach; a host that cannot be reached says so in ②', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { migrations: { hosts: officeHost, advance: 0 } } })).ok()).toBe(true);
  // One job on each host, made ahead through the fixture: this host's first, the office's after it.
  const make = async (prefix: string, workspace: string) => {
    const reply = await page.request.post(`${prefix}/api/migrations`, { headers: { cookie: 'pi_web_session=fixture.token' },
      data: { workspace, source: { kind: 'ssh', host: '10.0.0.7', port: 22, user: 'root', label: 'root@10.0.0.7' } } });
    expect(reply.ok()).toBe(true);
  };
  await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } });
  await make('', '/fixture/work');
  await make(`/__fixture/relay/${office.id}`, '/workspace/proj');
  await fakeApp(page, [local, office, lab], [lab.id]);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: copy.title, exact: true }).click();
  await panel(page).getByRole('button', { name: copy.history.toggle, exact: true }).click();
  const history = panel(page).getByRole('region', { name: copy.history.heading });
  await expect(history.getByRole('listitem')).toHaveCount(2);
  await expect(history.getByRole('listitem').nth(0)).toContainText(copy.history.row('办公室 Linux', 'proj'));
  await expect(history.getByRole('listitem').nth(1)).toContainText(copy.history.row('fixture-host', 'work'));
  await expect(history).toContainText(copy.history.unreachable('实验室'));
  await shoot(page, 'mac-1440-03-history');
  await plainWords(page);
  // Each host listed once: this one directly, the others through the relay.
  const listed = (await named(page, 'relay')).filter(([, request]) => (request as { path: string }).path === '/api/migrations').map(([host]) => host);
  expect(new Set(listed)).toEqual(new Set([office.id, lab.id]));
  await step(page, copy.steps.target).getByLabel(copy.target.host, { exact: true }).selectOption({ label: copy.target.option('实验室', true) });
  await expect(step(page, copy.steps.target).getByRole('alert')).toHaveText(copy.target.hostUnreachable('实验室'));
});

test('this Mac\'s own Docker: the app lists the old container and its package, the host makes the job and the app pumps it; cancel stops the pump', async ({ page }) => {
  await openSignedIn(page, [local, office], { advance: 0 });
  const source = step(page, copy.steps.source);
  await source.getByLabel(copy.source.label, { exact: true }).selectOption({ label: copy.source.macLocal });
  await expect(source.getByRole('radio', { name: copy.source.containerOption('polyforge-workstation', true, true) })).toBeChecked();
  await expect(source.getByRole('radio', { name: new RegExp(packageName) })).toBeChecked();
  await source.getByRole('button', { name: copy.source.start, exact: true }).click();
  const transfer = step(page, copy.steps.transfer);
  await expect(transfer).toContainText(copy.transfer.macLocal);
  const created = (await requests(page)).find(row => row.method === 'POST' && row.path === '/api/migrations');
  expect(created).toMatchObject({ host: 'self', body: { workspace: '/fixture/work', source: { kind: 'mac-local', engine: 'docker-desktop',
    container: localContainer, path: `/workspace/${packageName}`, size: 1_288_490_188, sha256: '1a2b3c4d'.repeat(8) } } });
  expect(await named(page, 'localPackages')).toEqual([[{ engine: 'docker-desktop', container: localContainer }]]);
  const [pump] = await named(page, 'pumpLocal');
  expect(pump).toEqual([{ jobId: expect.stringMatching(/^[0-9a-f]{16}$/), engine: 'docker-desktop', container: localContainer, path: `/workspace/${packageName}` }]);
  await shoot(page, 'mac-1440-04-local-pump');
  await transfer.getByRole('button', { name: copy.transfer.cancel, exact: true }).click();
  await expect(transfer).toContainText(copy.transfer.canceled);
  expect(await named(page, 'cancelLocal')).toEqual([[(pump[0] as { jobId: string }).jobId]]);
  // The cancel went once, from the main process (its own request here), not a second time from the page.
  expect((await requests(page)).filter(row => row.path.endsWith('/cancel'))).toHaveLength(1);
});

test('「把导出工具装进这个容器」 for this Mac\'s Docker goes through the app, a failure is retried; a Mac app of dev.29 offers it neither there nor through its relay', async ({ page }) => {
  test.setTimeout(60_000);
  await openSignedIn(page, [local, office], { advance: 0 }, [], { installFails: true });
  const source = step(page, copy.steps.source);
  await source.getByLabel(copy.source.label, { exact: true }).selectOption({ label: copy.source.macLocal });
  await expect(source.getByRole('radio', { name: copy.source.containerOption('polyforge-workstation', true, true) })).toBeChecked();
  await expect(source.getByRole('radio', { name: new RegExp(packageName) })).toBeChecked();
  const install = source.getByRole('button', { name: copy.kit.install, exact: true });
  await install.click();
  await expect(source.locator('.migration-kit-install').getByRole('alert'))
    .toHaveText(copy.kit.failed(copy.kit.cannot("mkdir: cannot create directory '/root/.claude/skills': Permission denied")));
  await install.click();
  await expect(source.locator('.migration-kit-install').getByRole('status'))
    .toHaveText(copy.kit.installed('polyforge-workstation', '/root/.pi/agent/skills/export-v02、/root/.claude/skills/export-v02'));
  expect(await named(page, 'installKit')).toEqual([[{ engine: 'docker-desktop', container: localContainer }], [{ engine: 'docker-desktop', container: localContainer }]]);
  // 「重新查找」 asks the app for the container's packages again; nothing went to any host.
  await source.getByRole('button', { name: copy.kit.research, exact: true }).click();
  await expect.poll(async () => (await named(page, 'localPackages')).length).toBe(2);
  expect((await requests(page)).filter(row => row.method === 'POST')).toEqual([]);
  await shoot(page, 'mac-1440-05-kit-installed');
  await plainWords(page);

  // A Mac app of dev.29 has no installKit: no button for this Mac's Docker, nor for a source reached through its relay.
  await openSignedIn(page, [local, office], { hosts: officeHost }, [], { noInstallKit: true });
  await source.getByLabel(copy.source.label, { exact: true }).selectOption({ label: copy.source.macLocal });
  await expect(source.getByRole('radio', { name: new RegExp(packageName) })).toBeChecked();
  await expect(source.getByRole('button', { name: copy.kit.install })).toHaveCount(0);
  const target = step(page, copy.steps.target);
  await target.getByLabel(copy.target.host, { exact: true }).selectOption({ label: copy.target.option('办公室 Linux', true) });
  await source.getByLabel(copy.source.label, { exact: true }).selectOption({ label: copy.source.saved('办公室 Linux', 'root@10.0.0.5') });
  await source.getByRole('button', { name: copy.source.connect, exact: true }).click();
  await expect(source.getByRole('radio', { name: new RegExp(packageName) })).toBeChecked();
  await expect(source.getByRole('button', { name: copy.kit.install })).toHaveCount(0);
});

test('a pump the app no longer runs (it quit) goes on with 「继续」: the page finds the engine by the job\'s container', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { migrations: { advance: 0 } } })).ok()).toBe(true);
  await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } });
  const made = await page.request.post('/api/migrations', { headers: { cookie: 'pi_web_session=fixture.token' }, data: { workspace: '/fixture/work',
    source: { kind: 'mac-local', engine: 'docker-desktop', container: localContainer, path: `/workspace/${packageName}`, size: 1_288_490_188,
      sha256: '1a2b3c4d'.repeat(8) } } });
  expect(made.ok()).toBe(true);
  const { job } = await made.json() as { job: { id: string } };
  expect((await page.request.post('/__fixture/migrations', { data: { patch: { status: 'waiting-pump' } } })).ok()).toBe(true);
  await fakeApp(page, [local, office]);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: copy.title, exact: true }).click();
  // The page picks the waiting job up by itself; this page never started its pump.
  const transfer = step(page, copy.steps.transfer);
  await expect(transfer).toContainText(copy.transfer.waitingPump);
  await transfer.getByRole('button', { name: copy.transfer.resume, exact: true }).click();
  await expect.poll(() => named(page, 'pumpLocal')).toEqual([[{ jobId: job.id, engine: 'docker-desktop', container: localContainer,
    path: `/workspace/${packageName}` }]]);
  expect(await named(page, 'localContainers')).toEqual([['docker-desktop']]);
});

test('this Mac\'s Docker, as the service takes it: a package without its .sha256 cannot go, one already in place is not pumped, a failed job pumps again after 「重新传输」', async ({ page }) => {
  await openSignedIn(page, [local, office], { advance: 0 }, [], { noSha: true });
  const source = step(page, copy.steps.source);
  await source.getByLabel(copy.source.label, { exact: true }).selectOption({ label: copy.source.macLocal });
  await expect(source.getByRole('radio', { name: new RegExp(packageName) })).toBeChecked();
  await expect(source.getByRole('group', { name: copy.source.packages }).getByRole('alert')).toHaveText(copy.source.noSha);
  await expect(source.getByRole('button', { name: copy.source.start, exact: true })).toBeDisabled();
  expect((await requests(page)).filter(row => row.method === 'POST')).toEqual([]);

  // With its .sha256: the job, its pump; the host fails it; 「重新传输」 starts the pump again.
  await openSignedIn(page, [local, office], { advance: 0 });
  await source.getByLabel(copy.source.label, { exact: true }).selectOption({ label: copy.source.macLocal });
  await source.getByRole('button', { name: copy.source.start, exact: true }).click();
  const transfer = step(page, copy.steps.transfer);
  await expect(transfer).toContainText(copy.transfer.macLocal);
  await expect.poll(async () => (await named(page, 'pumpLocal')).length).toBe(1);
  await page.request.post('/__fixture/migrations', { data: { patch: { status: 'failed', error: { code: 'docker-failed', message: '本机 Docker 停了。' } } } });
  await transfer.getByRole('button', { name: copy.transfer.retry, exact: true }).click();
  await expect(transfer).toContainText(copy.transfer.macLocal);
  await expect.poll(async () => (await named(page, 'pumpLocal')).length).toBe(2);

  // A package the host already holds: the job is importable at once and nothing is pumped.
  await openSignedIn(page, [local, office], { advance: 0, placed: true });
  await source.getByLabel(copy.source.label, { exact: true }).selectOption({ label: copy.source.macLocal });
  await source.getByRole('button', { name: copy.source.start, exact: true }).click();
  await expect(step(page, copy.steps.import).getByRole('button', { name: copy.import.run, exact: true })).toBeVisible();
  expect(await named(page, 'pumpLocal')).toEqual([]);
});

test('a new job the main process gave up waiting for (the host hashing a package in place) is found on that host and goes on', async ({ page }) => {
  // The page is the office host's; this Mac's own host is another target, reached through the relay.
  const mac: Row = { ...local, current: false };
  const shown: Row = { ...office, current: true };
  await openSignedIn(page, [shown, mac], { advance: 0, hosts: { local: { name: '本机', workspaces: [{ path: '/workspace/home', name: 'home', free: 1e12 }] } } },
    [], { slowCreate: ['local'] });
  await step(page, copy.steps.target).getByLabel(copy.target.host, { exact: true }).selectOption({ label: copy.target.option('本机', true) });
  await expect(step(page, copy.steps.target).getByLabel(copy.target.workspace, { exact: true }).locator('option')).toHaveText(['home']);
  const source = step(page, copy.steps.source);
  await source.getByLabel(copy.source.label, { exact: true }).selectOption({ label: copy.source.macLocal });
  await source.getByRole('button', { name: copy.source.start, exact: true }).click();
  await expect(step(page, copy.steps.transfer)).toContainText(copy.transfer.macLocal);
  const made = (await requests(page)).filter(row => row.host === 'local' && row.method === 'POST');
  expect(made.map(row => row.path)).toEqual(['/api/migrations']);
  const [pump] = await named(page, 'pumpLocal');
  expect(pump).toEqual([{ jobId: expect.stringMatching(/^[0-9a-f]{16}$/), engine: 'docker-desktop', container: localContainer, path: `/workspace/${packageName}` }]);
  await expect(source.getByRole('alert')).toHaveCount(0);
});
