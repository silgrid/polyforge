// carries: packages/host/src/host-health.ts, packages/host/src/native-health.ts
// 设置 › 主机 › 健康检查: a check runs the Bundle's `pf doctor --page` (a fake pf here) with the environment the station's pf
// gets, keeps each check it prints as it prints it (its items too, and after a cancel or a time-out), reads the disks
// of the host's directories, reports the station's umask (what terminals, sessions and steps inherit) and probes the
// download origins once; a doctor without a report, with exit 2 or past its time fails with the page's sentence; one
// check at a time.
import { PfError } from '@polyforge/kernel';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHostHealth, processUmask } from '../src/host-health.ts';
import type { HealthRunView, HostHealthOptions } from '../src/host-health.ts';
import { processOwner } from '../src/hostop/platform.ts';

const unix = { skip: process.platform === 'win32' && 'needs sh', timeout: 30_000 };
const verify = () => {};

const report = {
  checks: [
    { name: 'config', status: 'pass', detail: 'loaded from /x/config.toml', cell: 'default' },
    { name: 'pf build', status: 'pass', detail: '0.3.0-dev.31' },
    { name: 'host prerequisites', status: 'fail', detail: 'unmet: gcc — install it', cell: 'default' },
    { name: 'git identity', status: 'warn', detail: 'no user.name' },
  ],
  cells: { default: { harnesses: { pi: { bin: 'pi', found: true, version: '0.70.0' }, claude: { bin: 'claude', found: false } } } },
};

/** What `pf doctor --page` prints: a line a check, then the line with the cells. */
const pageLines = ({ checks, cells }: { checks: unknown[]; cells: unknown }) =>
  [...checks, { cells }].map(line => `${JSON.stringify(line)}\n`).join('');

/** A fake pf in `dir`: `mode` picks what it does; it keeps its argv and environment names in `dir/seen`. */
function fakePf(dir: string) {
  const pf = join(dir, 'pf');
  writeFileSync(join(dir, 'report'), pageLines(report));
  writeFileSync(join(dir, 'mode'), 'report');
  writeFileSync(pf, `#!/bin/sh
D='${dir}'
printf '%s\\n' "$*" > "$D/seen"
env | cut -d= -f1 | sort >> "$D/seen"
case "$(cat "$D/mode")" in
  report) cat "$D/report"; exit 1;;
  unloadable) head -n 1 "$D/report"; echo '{"cells":null}'; exit 1;;
  endless) head -n 2 "$D/report"; exit 1;;
  garbage) echo 'doctor: something broke' >&2; echo 'not json'; exit 1;;
  usage) echo 'usage: pf doctor' >&2; exit 2;;
  stall) head -n 2 "$D/report"; sleep 30; exit 0;;
esac
`);
  chmodSync(pf, 0o755);
  return { pf, mode: (mode: string) => writeFileSync(join(dir, 'mode'), mode), seen: () => readFileSync(join(dir, 'seen'), 'utf8') };
}

async function fixture(t: TestContext, { fail = new Set<string>(), doctorMs = 20_000, umask = undefined as HostHealthOptions['umask'],
  xcodeSelect = undefined as HostHealthOptions['xcodeSelect'],
  nativeLinux = undefined as HostHealthOptions['nativeLinux'], nativeTailscale = undefined as (((root: string) => HostHealthOptions['nativeTailscale']) | undefined),
  harnessNode = undefined as HostHealthOptions['harnessNode'], certExpiry = undefined as HostHealthOptions['certExpiry'],
  skills = undefined as HostHealthOptions['skills'], roots = () => [] as string[] } = {}) {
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
  const service = createHostHealth({ state: root, pf: fake.pf, request, timeouts: { doctorMs },
    env: { PATH: '/usr/bin:/bin', HOME: root, XDG_CONFIG_HOME: join(root, 'xdg') }, umask, xcodeSelect, nativeLinux, roots,
    ...(nativeTailscale ? { nativeTailscale: nativeTailscale(root) } : {}), harnessNode, certExpiry, skills,
    origins: async () => [{ id: 'npm', url: 'https://registry.npmmirror.com/' }, { id: 'github', url: 'https://github.com/' }] });
  t.after(() => service.close());
  const user = { kind: 'user' } as const;
  const signal = new AbortController().signal;
  const health = {
    view: () => service.read(user, { verify }, signal),
    act: (body: Record<string, unknown>, verify: () => void) => service.change(user, { body, verify }, signal),
    get busy() { return service.busy; },
  };
  /** Starts a check and answers it once it has ended. */
  const checked = async () => {
    await health.act({ action: 'run' }, verify);
    return until(() => health.view(), ended);
  };
  return { root, fake, asked, health, checked };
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

async function refused(promise: Promise<unknown>): Promise<PfError> {
  try { await promise; } catch (error) {
    assert.ok(error instanceof PfError, String(error));
    return error;
  }
  throw new Error('not refused');
}

const ended = (run: HealthRunView) => run.state !== 'running';

test('a check runs pf doctor --page with the station pf\'s environment, keeps the report and probes the origins once', unix, async t => {
  const { root, fake, asked, health } = await fixture(t, { fail: new Set(['github.com']) });
  assert.deepEqual(await health.view(), {});
  const started = await health.act({ action: 'run' }, verify);
  assert.equal(started.run?.state, 'running');
  const run = await until(() => health.view(), ended);
  assert.equal(run.state, 'done', JSON.stringify(run));
  // doctor's exit 1 (a failing row) is a report like any other; the harnesses are its cells' facts as they came.
  assert.deepEqual(run.doctor, { checks: report.checks,
    harnesses: { pi: { bin: 'pi', found: true, version: '0.70.0' }, claude: { bin: 'claude', found: false } } });
  const [argv, ...names] = fake.seen().trim().split('\n');
  assert.equal(argv, 'doctor --page');
  for (const name of names) {
    assert.ok(['PATH', 'HOME', 'XDG_CONFIG_HOME', 'PWD', 'SHLVL', '_', 'OLDPWD'].includes(name), name);
  }
  // The umask is this process's own, as /proc/self/status gives it.
  assert.equal(run.umask, /^Umask:\s*([0-7]{4})$/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]);
  // Any HTTP answer counts as reachable; a host that does not resolve says so as the installs do.
  assert.deepEqual(run.origins, [
    { id: 'npm', host: 'registry.npmmirror.com', ok: true },
    { id: 'github', host: 'github.com', ok: false,
      message: '连接 github.com 失败：主机解析不了 github.com 的地址（DNS）（ENOTFOUND）。请检查主机网络或代理后重试。' },
  ]);
  assert.deepEqual(asked.sort(), ['HEAD https://github.com/', 'HEAD https://registry.npmmirror.com/']);
  assert.match(run.startedAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(typeof run.elapsedMs, 'number');
  // The next check replaces it; the origins are probed again only then.
  const again = await health.act({ action: 'run' }, verify);
  assert.notEqual(again.run?.id, run.id);
  await until(() => health.view(), ended);
  assert.equal(asked.length, 4);
});

test('the host certificate\'s remaining days ride along: the reader\'s number, nothing when it reads none', unix, async t => {
  const { health, checked } = await fixture(t, { certExpiry: () => 42 });
  assert.equal((await checked()).certExpiry, 42);
  const unread = await fixture(t, { certExpiry: () => undefined });
  assert.equal('certExpiry' in (await unread.checked()), false);
});

test('the skills the host did not link ride along as given; nothing when every link is in place', unix, async t => {
  const found = [{ skill: 'polyforge', place: '~/.claude/skills', outcome: 'kept' }];
  const kept = await fixture(t, { skills: async () => found });
  assert.deepEqual((await kept.checked()).skills, found);
  const linked = await fixture(t, { skills: async () => [] });
  assert.equal('skills' in (await linked.checked()), false);
});

test('a check keeps the rows\' items', unix, async t => {
  const { root, fake, health } = await fixture(t);
  const items = [{ subject: 'app (/ws)', name: 'go', status: 'fail', detail: 'probe `go version` exited 1', hint: 'install Go' }, { name: 'x', status: 'pass' }];
  writeFileSync(join(root, 'report'), pageLines({ checks: [{ name: 'host prerequisites', status: 'fail', detail: 'unmet', cell: 'default', items },
    { name: 'pf build', status: 'pass', detail: 'v', items: [{ name: 7 }] }], cells: null }));
  fake.mode('report');
  await health.act({ action: 'run' }, verify);
  const run = await until(() => health.view(), ended);
  // The report is the Bundle's own: its rows and their items are kept as they came, not re-checked.
  assert.deepEqual(run.doctor?.checks, [{ name: 'host prerequisites', status: 'fail', detail: 'unmet', cell: 'default', items },
    { name: 'pf build', status: 'pass', detail: 'v', items: [{ name: 7 }] }]);
});

test('native health judges the supervisor and services from supervisor.json liveness and marker states', unix, async t => {
  const owner = processOwner(process.pid);
  assert.ok(owner);
  const calls: [string, string[]][] = [];
  const { root, asked, checked } = await fixture(t, {
    nativeLinux: { port: 25000, installRoot: '/fixture-install', command: async (file: string, args: string[]) => {
      calls.push([file, args]);
      return undefined;
    } },
  });
  const host = join(root, 'host');
  await mkdir(host);
  writeFileSync(join(host, 'prepared.json'), 'private-secret');
  writeFileSync(join(host, 'host-op.last.json'), 'private-secret');
  const startedAt = new Date().toISOString();
  const service = (pidStart: string) => ({ pid: owner.pid, pidStart, startedAt });
  const writeRecord = (supervisorPidStart: string, aihubPidStart: string, stationPidStart: string) =>
    writeFileSync(join(host, 'supervisor.json'), JSON.stringify({ v: 1, pid: owner.pid, bootId: owner.bootId,
      pidStart: supervisorPidStart, startedAt, version: '0.3.0-test',
      services: { aihub: service(aihubPidStart), station: service(stationPidStart) } }));
  const stale = `${owner.pidStart}-stale`;
  writeRecord(owner.pidStart, owner.pidStart, stale);
  const first = await checked();
  assert.equal(first.native, true);
  assert.deepEqual(first.services, {
    supervisor: { active: 'active', enabled: null }, aihub: { active: 'active', enabled: null },
    station: { active: 'inactive', enabled: null }, hold: false, unfinished: false,
  });
  assert.equal('tailscale' in first, false);
  assert.deepEqual(asked.sort(), ['HEAD https://github.com/', 'HEAD https://registry.npmmirror.com/']);
  assert.deepEqual(calls, []);
  // A dead supervisor leaves its services judged by their own pid and start time.
  writeRecord(stale, owner.pidStart, owner.pidStart);
  assert.deepEqual((await checked()).services, {
    supervisor: { active: 'inactive', enabled: null }, aihub: { active: 'active', enabled: null },
    station: { active: 'active', enabled: null }, hold: false, unfinished: false,
  });
  writeFileSync(join(host, 'hold'), 'private-secret');
  writeFileSync(join(host, 'host-op.json'), 'not even JSON: private-secret');
  writeFileSync(join(host, 'supervisor.json'), 'not json');
  const second = await checked();
  assert.deepEqual(second.services, {
    supervisor: { active: 'unknown', enabled: null }, aihub: { active: 'unknown', enabled: null },
    station: { active: 'unknown', enabled: null }, hold: true, unfinished: true,
  });
  assert.equal(readFileSync(join(host, 'host-op.json'), 'utf8'), 'not even JSON: private-secret');
});

test('the Mac host\'s own node: probed over its socket and page port, no row while the switch is off', unix, async t => {
  const dns = 'this-mac.some-tail.ts.net';
  const installRoot = '/fixture-install';
  const cli = `${installRoot}/current/tailscale/tailscale`;
  const calls: [string, string[]][] = [];
  // No host.json yet: the node is on by default and the page port is the Mac host's own.
  let backend: unknown = { BackendState: 'Running', Self: { DNSName: `${dns}.` }, CertDomains: [dns] };
  let serve: unknown = { TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } }, Web: Object.fromEntries([443, 8443].map((port, i) =>
    [`${dns}:${port}`, { Handlers: { '/': { Proxy: `http://127.0.0.1:${30143 + i}` } } }])) };
  const { root, health, checked } = await fixture(t, { nativeTailscale: stateRoot => ({ state: stateRoot, installRoot,
    command: async (file: string, args: string[]) => {
      calls.push([file, args]);
      if (file !== cli) throw new Error('unexpected command ' + file);
      return { stdout: args[2] === 'status' ? JSON.stringify(backend) : JSON.stringify(serve) };
    } }) });
  const socket = ['--socket', join(root, 'tailscale', 'tailscaled.sock')];
  const first = await checked();
  assert.equal(first.tailscale, 'serving');
  assert.deepEqual(calls, [[cli, [...socket, 'status', '--json', '--peers=false']], [cli, [...socket, 'serve', 'status', '--json']]]);

  await mkdir(join(root, 'host'), { recursive: true });
  writeFileSync(join(root, 'host/host.json'), JSON.stringify({ port: 30143, tailscaleEnabled: false }));
  calls.length = 0;
  assert.equal('tailscale' in (await checked()), false);
  assert.deepEqual(calls, []);

  writeFileSync(join(root, 'host/host.json'), JSON.stringify({ port: 30143 }));
  backend = { BackendState: 'NeedsLogin', AuthURL: 'https://example.invalid/private-secret' };
  assert.equal((await checked()).tailscale, 'signed-out');
  backend = { BackendState: 'Running', Self: { DNSName: `${dns}.` }, CertDomains: [] };
  assert.equal((await checked()).tailscale, 'no-certificate');
  backend = { BackendState: 'Running', Self: { DNSName: `${dns}.` }, CertDomains: [dns] };
  serve = 'not JSON';
  assert.equal((await checked()).tailscale, 'serve-unavailable');
  serve = null;
  assert.equal((await checked()).tailscale, 'serve-not-ready');
  serve = { TCP: {}, Web: {} };
  assert.equal((await checked()).tailscale, 'serve-not-ready');
  backend = { BackendState: 'Stopped' };
  assert.equal((await checked()).tailscale, 'not-running');
  assert.equal((await health.view()).run?.state, 'done');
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

test('a Mac without the Xcode command line tools says so; one with them and Linux say nothing', unix, async t => {
  const shown = async (code: number | null) => {
    const run = await (await fixture(t, { xcodeSelect: async () => code })).checked();
    assert.equal(run.state, 'done');
    return run.xcodeToolsMissing;
  };
  const own = Object.getOwnPropertyDescriptor(process, 'platform')!;
  t.after(() => Object.defineProperty(process, 'platform', own));
  const on = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { ...own, value });
  on('linux');
  assert.equal(await shown(2), undefined);
  on('darwin');
  assert.equal(await shown(2), true);
  assert.equal(await shown(0), undefined);
  // It did not run: nothing is known.
  assert.equal(await shown(null), undefined);
});

test('each check is readable while doctor still runs', unix, async t => {
  const { fake, health } = await fixture(t);
  fake.mode('stall');
  await health.act({ action: 'run' }, verify);
  const run = await until(() => health.view(), ({ doctor }) => doctor?.checks.length === 2);
  assert.equal(run.state, 'running');
  assert.deepEqual(run.doctor, { checks: report.checks.slice(0, 2) });
  await health.act({ action: 'cancel' }, verify);
});

test('cancel and timeout keep the checks that ended', unix, async t => {
  const first = { checks: report.checks.slice(0, 2) };
  const { fake, health } = await fixture(t);
  fake.mode('stall');
  await health.act({ action: 'run' }, verify);
  await until(() => health.view(), ({ doctor }) => doctor?.checks.length === 2);
  const cancelled = (await health.act({ action: 'cancel' }, verify)).run!;
  assert.deepEqual([cancelled.state, cancelled.doctor], ['cancelled', first]);
  const slow = await fixture(t, { doctorMs: 3000 });
  slow.fake.mode('stall');
  const timedOut = await slow.checked();
  assert.deepEqual([timedOut.state, timedOut.error, timedOut.doctor], ['failed', '检查超过 3 秒没有完成，已中止。', first]);
});

test('the last line ends the report, its cells null included; without it the checks stay and the check fails', unix, async t => {
  const { fake, checked } = await fixture(t);
  fake.mode('unloadable');
  const unloadable = await checked();
  assert.deepEqual([unloadable.state, unloadable.doctor], ['done', { checks: report.checks.slice(0, 1) }]);
  fake.mode('endless');
  const endless = await checked();
  assert.deepEqual([endless.state, endless.error, endless.doctor],
    ['failed', '检查没能完成：pf doctor 没有给出可读的报告。', { checks: report.checks.slice(0, 2) }]);
});

test('directories on one disk are one disk', { ...unix, skip: process.platform !== 'linux' && 'needs /dev/shm' }, async t => {
  const other = await mkdtemp('/dev/shm/pf-host-health-');
  t.after(() => rm(other, { recursive: true, force: true }));
  let roots: string[] = [];
  const { root, checked } = await fixture(t, { roots: () => roots });
  roots = [root, join(root, 'gone')];
  const one = (await checked()).disks;
  assert.deepEqual(one.map(disk => disk.holds), [['state', 'install', 'workspace']]);
  const { blocks, bsize } = statfsSync(root);
  assert.equal(one[0]!.totalBytes, blocks * bsize);
  assert.ok(one[0]!.usedBytes > 0 && one[0]!.usedBytes + one[0]!.availableBytes <= one[0]!.totalBytes, JSON.stringify(one));
  roots = [other, other];
  const two = (await checked()).disks;
  assert.deepEqual(two.map(disk => disk.holds), [['state', 'install'], ['workspace']]);
  assert.notEqual(two[1]!.totalBytes, two[0]!.totalBytes);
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
  assert.deepEqual(JSON.parse((await refused(health.act({ action: 'cancel' }, verify))).extra!.text).code, 'no-run');
  assert.equal((await refused(health.act({ action: 'go' }, verify))).httpStatus, 400);
  assert.equal((await refused(health.act({ action: 'prune', target: 'scratch' }, verify))).httpStatus, 400);
  assert.equal((await refused(health.act({ action: 'run', extra: 1 }, verify))).httpStatus, 400);
});
