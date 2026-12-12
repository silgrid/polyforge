// carries: apps/desktop/src/main/aihub-upgrade.ts
// The shared AIHub's 「升级…」 job of the Mac main process (polyforge#302): its connection is a fake whose run() executes
// the real remote scripts in sh against a temp work directory (fixtures/aihub-server.ts: fake curl and docker, a fake
// deploy.sh in the package). Drill first, then the upgrade of that drill; the job follows the detached run's log
// through dropped connections and an app restart, and maps deploy.sh's exit codes to its outcome.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { AihubUpgrader } from '../src/main/aihub-upgrade.ts';
import type { AihubUpgraderDeps } from '../src/main/aihub-upgrade.ts';
import type { SshConnection } from '../src/main/ssh-session.ts';
import { aihubArch } from '../src/shared/aihub-upgrade.ts';
import type { AihubSource, AihubUpgradeJob } from '../src/shared/aihub-upgrade.ts';
import type { SshFailure, SshTarget } from '../src/shared/client-app-bridge.ts';
import { publish, server } from './fixtures/aihub-server.ts';

const hub = 'https://hub.example.test';
const target: SshTarget = { host: 'hub.example.test', port: 22, user: 'root' };
const prune = 'aihub-backup-v0.3.0-dev.30-20261201T000000Z';
const machine = execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim();

type Server = ReturnType<typeof server>;

/** One running container with entrypoint /aihub, named aihub, printing v0.3.0-dev.31 (`count` of them). */
function aihubDocker(s: Server, count = 1) {
  const ids = Array.from({ length: count }, (_, n) => `c${n}`).join(' ');
  s.write('docker', '#!/bin/sh\nwhile [ "$1" = --host ]; do shift 2; done\nlast=; for a; do last=$a; done\ncase "$1 $*" in\n' +
    `  "ps "*) printf "%s\\n" ${ids} ;;\n` +
    `  *"{{json .Config.Entrypoint}}"*) echo '["/aihub","-data-dir","/data"]' ;;\n` +
    '  *"{{.Name}}"*) if [ "$last" = c0 ]; then echo /aihub; else echo "/aihub-$last"; fi ;;\n' +
    '  "exec "*) printf "v0.3.0-dev.31\\n" ;;\n' +
    '  *) exit 1 ;;\nesac\n');
}

/** A drill's deploy.sh: its plan names one old backup to delete. */
const planned = (version: string, exit = 0, tail = '') => '#!/bin/sh\necho "args: $*"\necho "== step 0: preflight =="\n' +
  `printf "@plan\\tfrom\\tv0.3.0-dev.31\\n@plan\\tto\\tv${version}\\n@plan\\tprune\\t${prune}\\n"\n` +
  `echo "== step 7: verify =="\n${tail}${exit === 0 ? `echo "deployed=v${version} previous=v0.3.0-dev.31"\n` : ''}exit ${exit}\n`;

/**
 * The upgrader against server `s`: logins hand out a connection running scripts in sh. `drop(n)`: the n-th run is
 * lost (the connection dropped); `refuse()`: logins fail while it says so.
 */
function upgrader(s: Server, source: AihubSource | null, options: { drop?: (n: number, script: string) => boolean; refuse?: () => boolean } = {}) {
  const events: (AihubUpgradeJob | null)[] = [];
  const logins: SshTarget[] = [];
  const archs: string[] = [];
  let runs = 0;
  let ended = 0;
  const connection = {
    async run(script: string) {
      runs += 1;
      if (options.drop?.(runs, script)) return { code: null, stdout: [], stderr: [], lost: true, timedOut: false };
      const result = s.sh(script);
      return { code: result.code, stdout: result.stdout, stderr: result.stderr.split('\n'), lost: false, timedOut: false };
    },
    end() { ended += 1; },
  } as unknown as SshConnection;
  const deps: AihubUpgraderDeps = {
    target: async aihub => aihub === hub ? target : undefined,
    login: async where => {
      logins.push(where);
      if (options.refuse?.()) return { ok: false, code: 'unreachable', message: 'unreachable' } satisfies SshFailure;
      return { ok: true, connection };
    },
    source: async arch => { archs.push(arch); return source; },
    notify: (_aihub, job) => { events.push(job); },
    stamp: (() => { let n = 0; return () => `20261206T1200${String(n++).padStart(2, '0')}Z`; })(),
    pollEvery: 30,
    work: s.work,
  };
  const core = new AihubUpgrader(deps);
  /** The job's outcome, within 15 s. */
  const outcome = async () => {
    for (let n = 0; n < 500; n++) {
      const job = core.job(hub);
      if (job?.result) return job;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error(`no outcome: ${JSON.stringify(core.job(hub))}`);
  };
  return { core, events, logins, archs, outcome, deps, counts: () => ({ runs, ended }) };
}

/** Kills a detached run left going (its process group). */
function killRun(s: Server) {
  try {
    const pid = Number(readFileSync(`${s.work}/current`, 'utf8').trim().split('\t')[3]);
    if (pid > 1) process.kill(-pid, 'SIGKILL');
  } catch { /* gone already */ }
}

const rootOnly = (t: { skip(why: string): void }) => {
  if (process.getuid?.() === 0) return false;
  t.skip('the scripts refuse a non-root login');
  return true;
};

test('「检查」 reads the server and the channel for its arch, and starts nothing', { timeout: 20_000 }, async t => {
  if (rootOnly(t)) return;
  const s = server(t);
  aihubDocker(s);
  const { core, archs, counts } = upgrader(s, publish(s));
  const check = await core.check(`${hub}/`);
  assert.deepEqual(check, {
    ok: true, ...(aihubArch(machine) && { arch: aihubArch(machine) }), containers: [{ name: 'aihub', version: 'v0.3.0-dev.31' }],
    ...(aihubArch(machine) && { latest: { version: '0.3.0-rc.1' } }),
  });
  assert.deepEqual(archs, aihubArch(machine) ? [aihubArch(machine)] : []);
  assert.equal(counts().ended, 1, 'the login is closed');
  assert.equal(core.job(hub), null);
  assert.deepEqual(await core.check('https://other.example.test'), { ok: false, code: 'not-found', message: '这台 AIHub 还没有设置 SSH 登录。' });
  assert.equal((await core.check('ftp://hub')).ok, false);
  rmDocker(s);
  assert.deepEqual(await core.check(hub), { ok: false, code: 'remote-failed', message: '服务器上没有 Docker。' });
});

/**
 * Takes docker off the server's PATH (the server has none): the fake goes, and a directory of this host's holding a real
 * one (a CI runner's /usr/bin) gives way to a copy of it without docker.
 */
function rmDocker(s: Server) {
  execFileSync('rm', ['-f', `${s.bin}/docker`]);
  s.env.PATH = s.env.PATH.split(':').map(dir => existsSync(join(dir, 'docker')) ? withoutDocker(s, dir) : dir).join(':');
}

function withoutDocker(s: Server, dir: string): string {
  const copy = join(s.root, `path${realpathSync(dir).replaceAll('/', '_')}`);
  if (!existsSync(copy)) {
    mkdirSync(copy);
    for (const name of readdirSync(dir)) if (name !== 'docker') symlinkSync(join(dir, name), join(copy, name));
  }
  return copy;
}

test('a drill first, then only the upgrade of that drill: its version and the old backups its plan named', { timeout: 30_000 }, async t => {
  if (rootOnly(t)) return;
  if (!aihubArch(machine)) return t.skip(`no AIHub for ${machine}`);
  const s = server(t);
  t.after(() => killRun(s));
  aihubDocker(s);
  const source = publish(s, '0.3.0-rc.1', 0, planned('0.3.0-rc.1'));
  const { core, events, outcome } = upgrader(s, source);

  // No drill yet: refused before anything runs.
  assert.deepEqual(await core.start(hub, { kind: 'upgrade', version: '0.3.0-rc.1', confirmPrune: [prune] }),
    { ok: false, code: 'invalid', message: '请先完成这个版本的演习。' });
  assert.equal(core.job(hub), null);

  const drill = await core.start(hub, { kind: 'drill', version: '0.3.0-rc.1' });
  assert.ok(drill.ok && !drill.attached && drill.job.kind === 'drill' && drill.job.phase === 'connect');
  const drilled = await outcome();
  assert.deepEqual(drilled.result, {
    ok: true, kind: 'drill', version: '0.3.0-rc.1', previous: 'v0.3.0-dev.31',
    plan: [{ key: 'from', value: 'v0.3.0-dev.31' }, { key: 'to', value: 'v0.3.0-rc.1' }, { key: 'prune', value: prune }],
  });
  assert.ok(drilled.lines.some(line => line.endsWith('--dry-run')), drilled.lines.join('\n'));
  assert.ok(drilled.lines.every(line => !line.startsWith('@')), 'markers stay out of the shown lines');
  const phases = events.filter(Boolean).map(job => job!.phase);
  // One read of the log may carry every step: the page gets the last phase of each read.
  assert.deepEqual([...new Set(phases)].slice(0, 2), ['connect', 'download'], phases.join());
  assert.equal(phases.at(-1), 'verify');

  // The drill named a backup to delete: the upgrade must confirm exactly it, and the drill's version.
  assert.equal((await core.start(hub, { kind: 'upgrade', version: '0.3.0-rc.1' }) as SshFailure).message, '要删除的旧备份与演习计划不一致，请重新演习。');
  assert.equal((await core.start(hub, { kind: 'upgrade', version: '0.3.0-beta.2', confirmPrune: [prune] }) as SshFailure).message, '请先完成这个版本的演习。');
  assert.equal((await core.start(hub, { kind: 'upgrade', version: '0.3.0-rc.1', container: 'aihub', confirmPrune: [prune] }) as SshFailure).message,
    '请先完成这个版本的演习。', 'another container than the drill\'s');
  assert.equal(core.job(hub)?.kind, 'drill', 'a refusal keeps the drill\'s outcome');

  const upgrade = await core.start(hub, { kind: 'upgrade', version: '0.3.0-rc.1', confirmPrune: [prune] });
  assert.ok(upgrade.ok && !upgrade.attached);
  const attached = await core.start(hub, { kind: 'drill', version: '0.3.0-rc.1' });
  assert.ok(attached.ok && attached.attached && attached.job.kind === 'upgrade', 'a second start attaches to the running job');
  assert.equal(core.dismiss(hub), false, 'a running job is not dismissed');
  const upgraded = await outcome();
  assert.ok(upgraded.result?.ok && upgraded.result.kind === 'upgrade', JSON.stringify(upgraded.result));
  assert.ok(upgraded.lines.includes(`args: v0.3.0-rc.1 --on-server --package ${s.work}/0.3.0-rc.1 --confirm v0.3.0-rc.1 --confirm-prune ${prune}`),
    upgraded.lines.join('\n'));
  assert.ok(upgraded.finished! >= upgraded.started);

  // An upgrade uses up its drill.
  assert.equal((await core.start(hub, { kind: 'upgrade', version: '0.3.0-rc.1', confirmPrune: [prune] }) as SshFailure).message, '请先完成这个版本的演习。');
  assert.equal(core.dismiss(hub), true);
  assert.equal(core.job(hub), null);
  assert.equal(events.at(-1), null);
});

test('refusals before the run: several containers without a pick, another channel version, a run already going, bad input', { timeout: 30_000 }, async t => {
  if (rootOnly(t)) return;
  if (!aihubArch(machine)) return t.skip(`no AIHub for ${machine}`);
  const s = server(t);
  t.after(() => killRun(s));
  aihubDocker(s, 2);
  const source = publish(s, '0.3.0-rc.1', 3);
  const { core, outcome } = upgrader(s, source);
  for (const bad of [null, { kind: 'drill', version: 'latest' }, { kind: 'drill', version: '0.3.0-rc.1', follow: 'yes' }]) {
    assert.equal((await core.start(hub, bad) as SshFailure).code, 'invalid', JSON.stringify(bad));
  }
  assert.equal((await core.start('https://u:p@hub', { kind: 'drill', version: '0.3.0-rc.1' }) as SshFailure).code, 'invalid');
  assert.equal((await core.start('https://other.example.test', { kind: 'drill', version: '0.3.0-rc.1' }) as SshFailure).code, 'not-found');

  await core.start(hub, { kind: 'drill', version: '0.3.0-rc.1' });
  assert.equal(((await outcome()).result as SshFailure).message, '服务器上有多个 AIHub 容器，请选择要升级的那个。');
  core.dismiss(hub);
  await core.start(hub, { kind: 'drill', version: '0.3.0-rc.0', container: 'aihub' });
  assert.equal(((await outcome()).result as SshFailure).message, '频道里的最新版本已经变了，请重新检查。');
  core.dismiss(hub);
  await core.start(hub, { kind: 'drill', version: '0.3.0-rc.1', container: 'aihub-c1' });
  for (let n = 0; n < 300 && !core.job(hub)?.lines.length; n++) await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(core.job(hub)?.lines.includes('container: aihub-c1'), JSON.stringify(core.job(hub)));

  // Another app (or this one after a restart) finds the run going: a new run is refused, following it is not.
  const other = upgrader(s, source);
  await other.core.start(hub, { kind: 'drill', version: '0.3.0-rc.1', container: 'aihub' });
  assert.deepEqual((await other.outcome()).result, { ok: false, code: 'busy', message: '服务器上已有一次演习或升级在进行，请等它结束。' });
  other.core.dismiss(hub);
  const check = await other.core.check(hub);
  assert.ok(check.ok && check.run?.state === 'running' && check.run.kind === 'drill', JSON.stringify(check));
  await other.core.start(hub, { kind: 'upgrade', version: '0.3.0-rc.1', follow: true });
  assert.deepEqual((await other.outcome()).result, { ok: false, code: 'not-found', message: '服务器上没有找到这次运行，请重新检查。' },
    'a follow names the run 「检查」 showed');
  other.core.dismiss(hub);
  await other.core.start(hub, { kind: 'drill', version: '0.3.0-rc.1', follow: true });
  const [mine, followed] = await Promise.all([outcome(), other.outcome()]);
  assert.ok(mine.result?.ok, JSON.stringify(mine.result));
  assert.ok(followed.result?.ok && followed.result.kind === 'drill', JSON.stringify(followed.result));
  assert.ok(followed.lines.includes('container: aihub-c1'), 'the followed job reads the run\'s log from its start');
});

test('the job follows the run through dropped connections; a login refused for longer than reconnectFor stops following', { timeout: 30_000 }, async t => {
  if (rootOnly(t)) return;
  if (!aihubArch(machine)) return t.skip(`no AIHub for ${machine}`);
  const s = server(t);
  t.after(() => killRun(s));
  aihubDocker(s);
  const source = publish(s, '0.3.0-rc.1', 1);
  let follows = 0;
  let refusing = 0;
  const dropping = upgrader(s, source, {
    // The second and third reads of the log lose the connection; the next two logins fail.
    drop: (_n, script) => script.includes('say total') && [2, 3].includes(++follows) && (refusing = 2) > 0,
    refuse: () => refusing-- > 0,
  });
  await dropping.core.start(hub, { kind: 'drill', version: '0.3.0-rc.1' });
  const done = await dropping.outcome();
  assert.ok(done.result?.ok, JSON.stringify(done.result));
  assert.ok(dropping.logins.length >= 4, `${dropping.logins.length} logins`);
  assert.deepEqual(done.plan, [{ key: 'running', value: 'v0.3.0-dev.31' }, { key: 'sql', value: 'none' }], 'no line read twice');
  assert.equal(dropping.logins.length, 8, 'the start, the follow, then 2 refused and 1 accepted after each drop');
  assert.equal(dropping.counts().ended, dropping.logins.length - 4, 'every connection that logged in is closed');

  killRun(s);
  const slow = publish(s, '0.3.0-rc.1', 5);
  let away = false;
  const gone = upgrader(s, slow, { drop: (_n, script) => away && script.includes('say total'), refuse: () => away });
  gone.deps.reconnectFor = 200;
  await gone.core.start(hub, { kind: 'drill', version: '0.3.0-rc.1' });
  for (let n = 0; n < 300 && gone.core.job(hub)?.phase !== 'check'; n++) await new Promise(resolve => setTimeout(resolve, 30));
  away = true;
  const stopped = await gone.outcome();
  assert.equal(stopped.result?.ok, false);
  assert.equal((stopped.result as SshFailure).code, 'disconnected');
  assert.match((stopped.result as SshFailure).message, /断开超过 5 分钟.*runs\/20261206T120000Z-drill-0\.3\.0-rc\.1\.log/);
});

test('deploy.sh\'s outcome: 10 rolled back, 11 unknown, 3 locked, 1 refused with its reason, a killed run lost', { timeout: 60_000 }, async t => {
  if (rootOnly(t)) return;
  if (!aihubArch(machine)) return t.skip(`no AIHub for ${machine}`);
  const s = server(t);
  t.after(() => killRun(s));
  aihubDocker(s);
  for (const [exit, tail, code, message] of [
    [10, 'echo "deploy: ROLLED_BACK to v0.3.0-dev.31"\n', 'rolled-back', /^新版本没有通过验证，已自动回到原来的版本。$/],
    [11, 'echo "deploy: UNKNOWN"\n', 'install-failed', /^升级状态不明.*按日志 .*runs\/.*-drill-0\.3\.0-rc\.1\.log 末尾/],
    [3, 'echo "deploy: another deploy holds the lock"\n', 'busy', /^服务器上另有一次部署在进行/],
    [1, 'echo "deploy: FAILED at step 0: the data volume is not mounted"\n', 'install-failed', /^没有执行：the data volume is not mounted$/],
  ] as const) {
    const source = publish(s, '0.3.0-rc.1', 0, planned('0.3.0-rc.1', exit, tail));
    const { core, outcome } = upgrader(s, source);
    await core.start(hub, { kind: 'drill', version: '0.3.0-rc.1' });
    const job = await outcome();
    const result = job.result as SshFailure;
    assert.equal(result.code, code, `exit ${exit}`);
    assert.match(result.message, message);
    assert.match(result.detail ?? '', /deploy: /, 'the log\'s last lines are the detail');
    // A failed drill is no drill: the upgrade stays refused.
    core.dismiss(hub);
    assert.equal((await core.start(hub, { kind: 'upgrade', version: '0.3.0-rc.1', confirmPrune: [prune] }) as SshFailure).message, '请先完成这个版本的演习。');
  }

  const source = publish(s, '0.3.0-rc.1', 30);
  const { core, outcome } = upgrader(s, source);
  await core.start(hub, { kind: 'drill', version: '0.3.0-rc.1' });
  for (let n = 0; n < 300 && core.job(hub)?.phase !== 'check'; n++) await new Promise(resolve => setTimeout(resolve, 30));
  killRun(s);
  const lost = (await outcome()).result as SshFailure;
  assert.equal(lost.code, 'install-failed');
  assert.match(lost.message, /^运行意外中止/);
});
