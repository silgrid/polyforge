// carries: apps/workstation/service/host-health.ts, apps/workstation/service/system-packages.ts, apps/workstation/service/station.ts
// 设置 › 主机 › 健康检查: a check runs the Bundle's `pf --json doctor` (a fake pf here) with the environment the station's pf
// gets plus mise's directories, keeps its report (its rows' items too), reads the state volume's disk, asks the container
// network once, reports the station's umask (what terminals, sessions and steps inherit) and probes the download origins once; a doctor without a report, with exit 2 or past its time fails with
// the page's sentence; one check at a time; cancel; 清理 runs the check with one of doctor's three prunes.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { createHostHealth, diskHolding, processUmask } from '../host-health.ts';
import type { HealthRunView, HostHealthOptions } from '../host-health.ts';
import { HttpError } from '../http.ts';
import type { Data } from '../http.ts';
import { createStation } from '../station.ts';

const unix = { skip: process.platform === 'win32' && 'needs sh', timeout: 30_000 };
const verify = () => {};

const report = {
  ok: false,
  checks: [
    { name: 'config', status: 'pass', detail: 'loaded from /x/cli.toml', cell: 'default' },
    { name: 'pf build', status: 'pass', detail: '0.3.0-dev.31' },
    { name: 'host prerequisites', status: 'fail', detail: 'unmet: gcc — install it', cell: 'default' },
    { name: 'git identity', status: 'warn', detail: 'no user.name' },
  ],
  cells: { default: { harnesses: { pi: { bin: 'pi', found: true, version: '0.70.0' }, claude: { bin: 'claude', found: false } } } },
};

/** A fake pf in `dir`: `mode` picks what it does; it keeps its argv and environment names in `dir/seen`. */
function fakePf(dir: string) {
  const pf = join(dir, 'pf');
  writeFileSync(join(dir, 'report.json'), JSON.stringify(report));
  writeFileSync(join(dir, 'mode'), 'report');
  writeFileSync(pf, `#!/bin/sh
D='${dir}'
printf '%s\\n' "$*" > "$D/seen"
env | cut -d= -f1 | sort >> "$D/seen"
for v in MISE_CONFIG_DIR MISE_DATA_DIR MISE_CACHE_DIR MISE_STATE_DIR MISE_TRUSTED_CONFIG_PATHS; do
  eval "x=\\\${$v-}"; [ -n "$x" ] && printf '%s=%s\\n' "$v" "$x" >> "$D/mise"
done
case "$(cat "$D/mode")" in
  report) cat "$D/report.json"; exit 1;;
  garbage) echo 'doctor: something broke' >&2; echo 'not json'; exit 1;;
  usage) echo 'usage: pf doctor' >&2; exit 2;;
  stall) sleep 30; exit 0;;
esac
`);
  chmodSync(pf, 0o755);
  return { pf, mode: (mode: string) => writeFileSync(join(dir, 'mode'), mode), seen: () => readFileSync(join(dir, 'seen'), 'utf8'),
    mise: () => { try { return readFileSync(join(dir, 'mise'), 'utf8'); } finally { rmSync(join(dir, 'mise'), { force: true }); } } };
}

async function fixture(t: TestContext, { fail = new Set<string>(), doctorMs = 20_000,
  containerNetwork = undefined as HostHealthOptions['containerNetwork'], umask = undefined as HostHealthOptions['umask'] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-health-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakePf(root);
  const asked: string[] = [];
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    asked.push(`${init?.method ?? 'GET'} ${url}`);
    if (fail.has(new URL(url).host)) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const health = createHostHealth({ state: root, pf: fake.pf, request, timeouts: { doctorMs },
    env: { PATH: '/usr/bin:/bin', HOME: root, XDG_CONFIG_HOME: join(root, 'xdg') }, containerNetwork, ...(umask && { umask }),
    // The station's own environment names mise's directories (base image B); pf's does not carry them.
    miseFrom: { HOME: root, MISE_CONFIG_DIR: join(root, 'mise-config'), MISE_DATA_DIR: join(root, 'mise-data'), PF_STATION_WORKSPACE: '/ws' },
    origins: () => [{ id: 'ubuntu', url: 'https://mirrors.ustc.edu.cn/ubuntu/' }, { id: 'npm', url: 'https://registry.npmmirror.com/' },
      { id: 'github', url: 'https://github.com/' }] });
  t.after(() => health.close());
  return { root, fake, asked, health };
}

async function until(read: () => Promise<{ run?: HealthRunView }>, done: (run: HealthRunView) => boolean, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const { run } = await read();
    if (run && done(run)) return run;
    if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(run)}`);
    await delay(25);
  }
}

async function refused(promise: Promise<unknown>): Promise<HttpError> {
  try { await promise; } catch (error) {
    assert.ok(error instanceof HttpError, String(error));
    return error;
  }
  throw new Error('not refused');
}

const ended = (run: HealthRunView) => run.state !== 'running';

test('a check runs pf --json doctor with the station pf\'s environment, keeps the report and probes the origins once', unix, async t => {
  const { root, fake, asked, health } = await fixture(t, { fail: new Set(['github.com']) });
  assert.deepEqual(await health.view(), {});
  const started = await health.act({ action: 'run' }, verify);
  assert.equal(started.run?.state, 'running');
  const run = await until(() => health.view(), ended);
  assert.equal(run.state, 'done', JSON.stringify(run));
  // doctor's exit 1 (a failing row) is a report like any other.
  assert.deepEqual(run.doctor, { ok: false, checks: report.checks,
    harnesses: { pi: { found: true, version: '0.70.0' }, claude: { found: false } } });
  const [argv, ...names] = fake.seen().trim().split('\n');
  assert.equal(argv, '--json doctor');
  for (const name of names) {
    assert.ok(['PATH', 'HOME', 'XDG_CONFIG_HOME', 'PWD', 'SHLVL', '_', 'OLDPWD'].includes(name) || name.startsWith('MISE_'), name);
  }
  // mise's directories go along (mise-shims.ts miseEnv): pf's XDG_CONFIG_HOME would otherwise move mise's configuration, and
  // a probe of a tool 开发环境 set as default would answer "No version is set for shim" (dev.31, owner 12-06).
  assert.deepEqual(fake.mise().trim().split('\n'), [`MISE_CONFIG_DIR=${join(root, 'mise-config')}`, `MISE_DATA_DIR=${join(root, 'mise-data')}`,
    `MISE_CACHE_DIR=${join(root, '.cache', 'mise')}`, `MISE_STATE_DIR=${join(root, '.local', 'state', 'mise')}`, 'MISE_TRUSTED_CONFIG_PATHS=/ws']);
  // The state volume's disk: the host resources' disk that holds the state directory.
  assert.ok(run.disk && root.startsWith(run.disk.path) && run.disk.totalBytes > 0 && run.disk.usedBytes <= run.disk.totalBytes,
    JSON.stringify(run.disk));
  // No engine: no container network row.
  assert.equal(run.containerNetwork, undefined);
  // The umask is this process's own, as /proc/self/status gives it.
  assert.equal(run.umask, /^Umask:\s*([0-7]{4})$/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]);
  // Any HTTP answer counts as reachable; a host that does not resolve says so as the installs do.
  assert.deepEqual(run.origins, [
    { id: 'ubuntu', host: 'mirrors.ustc.edu.cn', ok: true },
    { id: 'npm', host: 'registry.npmmirror.com', ok: true },
    { id: 'github', host: 'github.com', ok: false,
      message: '连接 github.com 失败：主机解析不了 github.com 的地址（DNS）（ENOTFOUND）。请检查主机网络或代理后重试。' },
  ]);
  assert.deepEqual(asked.sort(), ['HEAD https://github.com/', 'HEAD https://mirrors.ustc.edu.cn/ubuntu/', 'HEAD https://registry.npmmirror.com/']);
  assert.match(run.startedAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(typeof run.elapsedMs, 'number');
  // The next check replaces it; the origins are probed again only then.
  const again = await health.act({ action: 'run' }, verify);
  assert.notEqual(again.run?.id, run.id);
  await until(() => health.view(), ended);
  assert.equal(asked.length, 6);
});

test('a check keeps the rows\' items and asks the container network once', unix, async t => {
  const asked: string[] = [];
  const { root, fake, health } = await fixture(t, { containerNetwork: async signal => {
    asked.push(signal.aborted ? 'aborted' : 'asked');
    return { status: 'fail', summary: '容器的 bridge 网络和端口映射用不了。', command: 'modprobe nft_masq nft_nat', detail: 'network: os error 2' };
  } });
  const items = [{ subject: 'app (/ws)', name: 'go', status: 'fail', detail: 'probe `go version` exited 1', hint: 'install Go' }, { name: 'x', status: 'pass' }];
  writeFileSync(join(root, 'report.json'), JSON.stringify({ ok: false, checks: [{ name: 'host prerequisites', status: 'fail', detail: 'unmet', cell: 'default', items },
    { name: 'pf build', status: 'pass', detail: 'v', items: [{ name: 7 }] }] }));
  fake.mode('report');
  await health.act({ action: 'run' }, verify);
  const run = await until(() => health.view(), ended);
  assert.deepEqual(run.doctor?.checks, [{ name: 'host prerequisites', status: 'fail', detail: 'unmet', cell: 'default', items },
    { name: 'pf build', status: 'pass', detail: 'v' }]);
  assert.deepEqual(run.containerNetwork, { status: 'fail', summary: '容器的 bridge 网络和端口映射用不了。', command: 'modprobe nft_masq nft_nat',
    detail: 'network: os error 2' });
  assert.deepEqual(asked, ['asked']);
});

test('the umask row is the station process\'s: four octal digits, or no row when it does not read', { ...unix, skip: process.platform !== 'linux' && 'reads /proc' }, async t => {
  const previous = process.umask(0o077);
  try { assert.equal(processUmask(), '0077'); } finally { process.umask(previous); }
  assert.equal(processUmask(), previous.toString(8).padStart(4, '0'));
  const shown = await fixture(t, { umask: () => '0077' });
  await shown.health.act({ action: 'run' }, verify);
  assert.equal((await until(() => shown.health.view(), ended)).umask, '0077');
  const unread = await fixture(t, { umask: () => undefined });
  await unread.health.act({ action: 'run' }, verify);
  const run = await until(() => unread.health.view(), ended);
  assert.equal(run.state, 'done');
  assert.equal('umask' in run, false);
});

test('清理 runs the check with one of doctor\'s three prunes; anything else is a 400; one check at a time', unix, async t => {
  const { fake, health } = await fixture(t);
  for (const target of ['scratch', 'capsules', 'rebuildables']) {
    const started = await health.act({ action: 'prune', target }, verify);
    assert.equal(started.run?.prune, target);
    const run = await until(() => health.view(), ended);
    assert.deepEqual([run.state, run.prune], ['done', target]);
    assert.equal(fake.seen().split('\n')[0], `--json doctor --prune-${target}`);
  }
  for (const input of [{ action: 'prune' }, { action: 'prune', target: 'everything' }, { action: 'prune', target: 'scratch', more: 1 }]) {
    assert.equal((await refused(health.act(input, verify))).status, 400, JSON.stringify(input));
  }
  fake.mode('stall');
  await health.act({ action: 'run' }, verify);
  const busy = await refused(health.act({ action: 'prune', target: 'scratch' }, verify));
  assert.deepEqual([busy.status, busy.extra.code], [409, 'busy']);
  await health.act({ action: 'cancel' }, verify);
});

test('the state volume\'s disk is the resources\' disk holding the state directory, by its longest mount point', () => {
  const disk = (mount: string, also: string[], usedBytes: number) => ({ mount, also, fs: 'ext4', totalBytes: 100, usedBytes, availableBytes: 100 - usedBytes });
  const disks = [disk('/', [], 10), disk('/workspace', ['/var/lib/polyforge/station'], 80), { mount: '/data', also: [], fs: 'xfs', unreadable: true as const }];
  assert.deepEqual(diskHolding(disks, '/var/lib/polyforge/station'), { path: '/var/lib/polyforge/station', totalBytes: 100, usedBytes: 80,
    availableBytes: 20 });
  assert.deepEqual(diskHolding(disks, '/var/lib/polyforge/stationx'), { path: '/', totalBytes: 100, usedBytes: 10, availableBytes: 90 });
  assert.equal(diskHolding(disks, '/data/state'), undefined);
  assert.equal(diskHolding([], '/x'), undefined);
});

test('a doctor without a report, with exit 2 or past its time fails with the page\'s sentence and the output as detail', unix, async t => {
  const { fake, health } = await fixture(t, { doctorMs: 500 });
  fake.mode('garbage');
  await health.act({ action: 'run' }, verify);
  const garbage = await until(() => health.view(), ended);
  assert.deepEqual([garbage.state, garbage.error], ['failed', '检查没能完成：pf doctor 没有给出可读的报告。']);
  assert.match(garbage.detail ?? '', /doctor: something broke/);
  assert.equal(garbage.doctor, undefined);
  fake.mode('usage');
  await health.act({ action: 'run' }, verify);
  const usage = await until(() => health.view(), ended);
  assert.deepEqual([usage.state, usage.error], ['failed', '检查没能完成：pf doctor 退出码 2。']);
  fake.mode('stall');
  await health.act({ action: 'run' }, verify);
  const slow = await until(() => health.view(), ended);
  assert.deepEqual([slow.state, slow.error], ['failed', '检查超过 1 秒没有完成，已中止。']);
});

test('one check at a time; cancel stops it; a bad action is a 400', unix, async t => {
  const { fake, health } = await fixture(t);
  fake.mode('stall');
  const first = await health.act({ action: 'run' }, verify);
  const second = await health.act({ action: 'run' }, verify);
  assert.equal(second.run?.id, first.run?.id);
  assert.equal(health.busy, true);
  const cancelled = await health.act({ action: 'cancel' }, verify);
  assert.equal(cancelled.run?.state, 'cancelled');
  assert.equal(health.busy, false);
  assert.deepEqual((await refused(health.act({ action: 'cancel' }, verify))).extra.code, 'no-run');
  assert.equal((await refused(health.act({ action: 'go' }, verify))).status, 400);
  assert.equal((await refused(health.act({ action: 'run', extra: 1 }, verify))).status, 400);
});

test('重建环境 starts a check (or joins the running one) and gets it back once it has ended, as the page sees it', unix, async t => {
  const { fake, health } = await fixture(t);
  const run = await health.checked();
  assert.equal(run.state, 'done');
  assert.deepEqual(run.doctor?.checks.filter(row => row.status === 'fail').map(row => row.name), ['host prerequisites']);
  assert.deepEqual((await health.view()).run?.id, run.id);
  fake.mode('stall');
  const page = await health.act({ action: 'run' }, verify);
  const joined = health.checked();
  await delay(50);
  await health.act({ action: 'cancel' }, verify);
  assert.deepEqual([(await joined).id, (await joined).state], [page.run?.id, 'cancelled']);
});

test('the station serves /api/host/health and /api/host/system-packages to a signed-in page only (station.ts)', { ...unix, timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-health-station-'));
  const previous = process.env.HOME;
  process.env.HOME = join(root, 'home');
  t.after(async () => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'home'));
  await mkdir(join(root, 'workspace'));
  const fake = fakePf(root);
  const origin = 'https://station.test';
  const password = 'fixture password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_WORKSPACE: join(root, 'workspace'),
    PF_STATION_STATE: join(root, 'state'), PF_STATION_PF: fake.pf });
  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('Unexpected agent launch'); } };
  const station = createStation(config, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  const port = (station.server.address() as AddressInfo).port;
  const api = (path: string, cookie = '', data?: object) => new Promise<{ code: number; body: Data; cookie: string }>((done, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', headers: {
      host: config.origin.host, origin, cookie, ...(data && { 'content-type': 'application/json' }),
    } }, res => {
      let raw = '';
      res.setEncoding('utf8').on('data', chunk => { raw += chunk; });
      res.on('end', () => done({ code: res.statusCode!, body: JSON.parse(raw), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] ?? '' }));
    });
    req.on('error', reject).end(data ? JSON.stringify(data) : undefined);
  });
  for (const path of ['/api/host/health', '/api/host/system-packages']) {
    assert.equal((await api(path)).code, 401, path);
    assert.equal((await api(path, '', { action: 'run' })).code, 401, path);
  }
  const { cookie } = await api('/api/web-auth', '', { password });
  // This development host is no host container: the list reads, nothing installs.
  const packages = await api('/api/host/system-packages', cookie);
  assert.deepEqual([packages.code, packages.body.support, packages.body.reason], [200, 'unsupported', 'not-supervised']);
  const install = await api('/api/host/system-packages', cookie, { action: 'install', names: ['jq'] });
  assert.deepEqual([install.code, install.body.code], [409, 'not-supervised']);
  assert.equal((await api('/api/host/system-packages?x=1', cookie)).code, 400);
  assert.deepEqual((await api('/api/host/health', cookie)).body, {});
  const started = await api('/api/host/health', cookie, { action: 'run' });
  assert.equal(started.code, 200);
  const deadline = Date.now() + 30_000;
  let run = (started.body.run ?? {}) as Data;
  while (run.state === 'running' && Date.now() < deadline) {
    await delay(50);
    run = (await api('/api/host/health', cookie)).body.run as Data;
  }
  assert.equal(run.state, 'done', JSON.stringify(run));
  assert.equal((run.doctor as Data).ok, false);
  assert.match(fake.seen(), /^--json doctor\n/);
  assert.equal((await api('/api/host/health', cookie, { action: 'nope' })).code, 400);
});
