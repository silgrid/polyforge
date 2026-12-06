// carries: apps/client/src/shared/aihub-upgrade.ts
// The shared AIHub upgrade's remote scripts run for real in sh against a temp work directory, with a fake docker and a
// fake curl on PATH and a fake deploy.sh in the package (polyforge#302); no network, no real Docker, no inherited env.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import {
  aihubAddress, aihubArch, aihubCheckScript, aihubFollowScript, aihubInputIssue, aihubStartScript, deployLine, deployPrevious,
  deployReason, parseAihubCheck, parseAihubFollow,
} from '../src/shared/aihub-upgrade.ts';
import type { AihubSource } from '../src/shared/aihub-upgrade.ts';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** A temp server: work dir, fake bins, served files (by URL base name), and a sh runner with only PATH and HOME. */
function server(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'pf-b1-hubupg-scripts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), served = join(root, 'served'), work = join(root, 'work');
  mkdirSync(bin); mkdirSync(served);
  const write = (name: string, text: string) => { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755); };
  // curl --proto =https -fsSL --retry 3 -o OUT URL: copies served/<base name of URL>, fails for a missing one
  write('curl', '#!/bin/sh\nout=; url=\nwhile [ $# -gt 0 ]; do case $1 in -o) out=$2; shift ;; https://*) url=$1 ;; esac; shift; done\n' +
    `echo "$url" >> ${join(root, 'curl.log')}\n` +
    `cp "${served}/\${url##*/}" "$out"\n`);
  // No case reaches a real Docker: the default docker answers nothing and fails; a case writes its own.
  write('docker', '#!/bin/sh\nexit 1\n');
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, LC_ALL: 'C' };
  const sh = (script: string) => {
    const result = spawnSync('sh', ['-c', script], { env, encoding: 'utf8', timeout: 20_000 });
    return { code: result.status, stdout: result.stdout.split('\n').filter(Boolean), stderr: result.stderr };
  };
  return { root, bin, served, work, write, sh, env };
}

/** A deploy package (deploy.sh that prints its args, a step, a plan and the env, sleeping SLEEP seconds) and an archive. */
function publish(s: ReturnType<typeof server>, version = '0.3.0-beta.1', sleep = 0): AihubSource {
  const kit = join(s.root, 'kit');
  mkdirSync(join(kit, 'sql'), { recursive: true });
  writeFileSync(join(kit, 'deploy.sh'), '#!/bin/sh\necho "args: $*"\necho "container: ${AIHUB_CONTAINER:-none}"\n' +
    'echo "== step 0: preflight =="\nprintf "@plan\\trunning\\tv0.3.0-dev.31\\n"\nprintf "@plan\\tsql\\tnone\\n"\n' +
    `sleep ${sleep}\necho "== step 7: verify =="\necho "deployed=v${version} previous=v0.3.0-dev.31"\n`);
  const kitFile = `polyforge-aihub-deploy-${version}.tar.gz`, archiveFile = `polyforge-aihub-${version}-amd64.tar.zst`;
  execFileSync('tar', ['-czf', join(s.served, kitFile), '-C', kit, '.']);
  writeFileSync(join(s.served, archiveFile), `archive ${version}`);
  const file = (name: string) => ({ url: `https://dl.example.test/channels/dev/aihub/amd64/${name}`, file: name,
    sha256: sha(readFileSync(join(s.served, name))), size: statSync(join(s.served, name)).size });
  return { version, arch: 'amd64', archive: file(archiveFile), deploy: file(kitFile), imageId: `sha256:${'a'.repeat(64)}`, manifestDigest: `sha256:${'b'.repeat(64)}` };
}

/** Follows `log` until its @exit line (≤ 15 s): every line and the final report. */
async function follow(s: ReturnType<typeof server>, log: string) {
  const lines: string[] = [];
  for (let n = 0; n < 150; n++) {
    const report = parseAihubFollow(s.sh(aihubFollowScript(log, lines.length, s.work)).stdout);
    lines.push(...report.lines);
    if (lines.some(line => line.startsWith('@exit '))) return lines;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`no @exit in ${log}: ${lines.join(' | ')}`);
}

const started = (stdout: string[]) => stdout.find(line => line.startsWith('@pf\tlog\t'))?.split('\t')[2];

test('aihubAddress keys a saved target by origin and refuses anything but an http(s) root address', { timeout: 5000 }, () => {
  assert.equal(aihubAddress('https://Hub.Example.com/'), 'https://hub.example.com');
  assert.equal(aihubAddress('https://hub.example.com:443'), 'https://hub.example.com');
  assert.equal(aihubAddress('http://10.0.0.5:8080'), 'http://10.0.0.5:8080');
  for (const bad of ['ftp://hub', 'https://u:p@hub', 'https://hub/x', 'https://hub/?q', 'hub.example.com', ' https://hub', 1, undefined]) {
    assert.equal(aihubAddress(bad), undefined, String(bad));
  }
  assert.equal(aihubArch('x86_64'), 'amd64');
  assert.equal(aihubArch('aarch64'), 'arm64');
  assert.equal(aihubArch('riscv64'), undefined);
});

test('aihubInputIssue: a drill or upgrade of a channel version; backups to prune only with an upgrade, by their exact names', { timeout: 5000 }, () => {
  assert.equal(aihubInputIssue({ kind: 'drill', version: '0.3.0-beta.1' }), undefined);
  assert.equal(aihubInputIssue({ kind: 'upgrade', version: '0.3.0', container: 'aihub', confirmPrune: ['aihub-backup-v0.3.0-dev.31-20261206T101010Z'] }), undefined);
  for (const [bad, why] of [
    [{ kind: 'revert', version: '0.3.0' }, 'kind'], [{ kind: 'drill', version: 'v0.3.0' }, 'version'], [{ kind: 'drill', version: '0.3.0; rm -rf /' }, 'version'],
    [{ kind: 'drill', version: '0.3.0', container: 'a b' }, 'container'],
    [{ kind: 'drill', version: '0.3.0', confirmPrune: ['aihub-backup-v1-20261206T101010Z'] }, 'confirmPrune'],
    [{ kind: 'upgrade', version: '0.3.0', confirmPrune: ['../x'] }, 'confirmPrune'], [null, 'input'],
  ] as const) assert.equal(aihubInputIssue(bad), why, JSON.stringify(bad));
});

test('the check script lists the running containers whose entrypoint is /aihub with the version each prints, root and arch', { timeout: 20_000 }, t => {
  const s = server(t);
  s.write('docker', '#!/bin/sh\nwhile [ "$1" = --host ]; do shift 2; done\ncase "$1 $*" in\n' +
    '  "ps "*) printf "%s\\n" aaa bbb ;;\n' +
    `  *"{{json .Config.Entrypoint}}"*aaa*) echo '["/aihub","-data-dir","/data"]' ;;\n` +
    `  *"{{json .Config.Entrypoint}}"*bbb*) echo '["/docker-entrypoint.sh"]' ;;\n` +
    '  *"{{.Name}}"*aaa*) echo /aihub ;;\n' +
    '  "exec "*aaa*) printf "v0.3.0-dev.31\\n" ;;\n' +
    '  *) exit 1 ;;\nesac\n');
  const result = s.sh(aihubCheckScript(s.work));
  assert.equal(result.code, 0, result.stderr);
  const report = parseAihubCheck(result.stdout, s.work);
  assert.equal(report.uid, String(process.getuid?.() ?? 0));
  assert.ok(report.machine);
  if (report.uid === '0') assert.deepEqual(report.containers, [{ name: 'aihub', version: 'v0.3.0-dev.31' }]);
  assert.equal(report.run, undefined);
});

test('a drill downloads and checks both files, unpacks the package beside the archive and runs deploy.sh --dry-run detached', { timeout: 30_000 }, async t => {
  if (process.getuid?.() !== 0) return t.skip('the scripts refuse a non-root login');
  const s = server(t);
  const source = publish(s);
  const out = s.sh(aihubStartScript(source, { kind: 'drill', version: source.version }, '20261206T120000Z', s.work));
  assert.equal(out.code, 0, out.stderr);
  const log = started(out.stdout);
  assert.equal(log, `${s.work}/runs/20261206T120000Z-drill-0.3.0-beta.1.log`, out.stdout.join('\n'));
  const lines = await follow(s, log!);
  const dir = `${s.work}/0.3.0-beta.1`;
  assert.ok(lines.includes(`args: v0.3.0-beta.1 --on-server --package ${dir} --dry-run`), lines.join('\n'));
  assert.ok(lines.includes('container: none'));
  assert.equal(lines.at(-1), '@exit 0');
  assert.deepEqual(lines.map(deployLine).filter(Boolean), [
    { phase: 'check' }, { plan: { key: 'running', value: 'v0.3.0-dev.31' } }, { plan: { key: 'sql', value: 'none' } }, { phase: 'verify' }, { exit: 0 },
  ]);
  assert.equal(deployPrevious(lines), 'v0.3.0-dev.31');
  assert.equal(readFileSync(`${dir}/image.tar.zst`, 'utf8'), 'archive 0.3.0-beta.1');
  assert.deepEqual(JSON.parse(readFileSync(`${dir}/package.json`, 'utf8')), {
    version: '0.3.0-beta.1', arch: 'amd64', imageId: source.imageId, manifestDigest: source.manifestDigest, archive: 'image.tar.zst',
  });
  // The check script sees the run as ended with its exit code.
  const check = parseAihubCheck(s.sh(aihubCheckScript(s.work)).stdout, s.work);
  assert.deepEqual(check.run, { kind: 'drill', version: '0.3.0-beta.1', log, state: 'ended', exit: 0 });
  // A second drill reuses the downloads (sha256 still right): curl is not asked again.
  const curls = readFileSync(join(s.root, 'curl.log'), 'utf8').trim().split('\n').length;
  assert.equal(curls, 2);
  const again = s.sh(aihubStartScript(source, { kind: 'drill', version: source.version }, '20261206T120100Z', s.work));
  await follow(s, started(again.stdout)!);
  assert.equal(readFileSync(join(s.root, 'curl.log'), 'utf8').trim().split('\n').length, curls);
});

test('an upgrade passes --confirm, the backups to prune and the container; the run outlives the shell that started it', { timeout: 30_000 }, async t => {
  if (process.getuid?.() !== 0) return t.skip('the scripts refuse a non-root login');
  const s = server(t);
  const source = publish(s, '0.3.0-beta.1', 2);
  // The starting shell is killed (kill -9) right after it printed the log: as an SSH session that drops.
  const child = spawn('sh', ['-c', aihubStartScript(source, {
    kind: 'upgrade', version: source.version, container: 'team-hub', confirmPrune: ['aihub-backup-v0.3.0-dev.30-20261201T000000Z'],
  }, '20261206T120000Z', s.work)], { env: s.env });
  let text = '';
  const log = await new Promise<string>((resolve, reject) => {
    child.stdout.on('data', chunk => {
      text += chunk;
      const found = started(text.split('\n'));
      if (found) { child.kill('SIGKILL'); resolve(found); }
    });
    child.on('exit', () => setTimeout(() => reject(new Error(`no log: ${text}`)), 200));
  });
  const first = parseAihubFollow(s.sh(aihubFollowScript(log, 0, s.work)).stdout);
  assert.equal(first.alive, true, 'the deploy runs on');
  const lines = await follow(s, log);
  assert.ok(lines.includes(`args: v0.3.0-beta.1 --on-server --package ${s.work}/0.3.0-beta.1 --confirm v0.3.0-beta.1 --confirm-prune aihub-backup-v0.3.0-dev.30-20261201T000000Z`), lines.join('\n'));
  assert.ok(lines.includes('container: team-hub'));
  assert.equal(lines.at(-1), '@exit 0');
  assert.equal(parseAihubFollow(s.sh(aihubFollowScript(log, lines.length, s.work)).stdout).alive, false);
});

test('a second run while one is going is refused; a wrong download is removed and nothing starts', { timeout: 30_000 }, async t => {
  if (process.getuid?.() !== 0) return t.skip('the scripts refuse a non-root login');
  const s = server(t);
  const source = publish(s, '0.3.0-beta.1', 3);
  const first = started(s.sh(aihubStartScript(source, { kind: 'drill', version: source.version }, '20261206T120000Z', s.work)).stdout)!;
  const busy = s.sh(aihubStartScript(source, { kind: 'upgrade', version: source.version }, '20261206T120001Z', s.work));
  assert.ok(busy.stdout.includes('@pf\terror\tbusy'), busy.stdout.join('\n'));
  assert.equal(parseAihubCheck(s.sh(aihubCheckScript(s.work)).stdout, s.work).run?.state, 'running');
  await follow(s, first);
  // The served archive is not the one the envelope names: removed, no run.
  writeFileSync(join(s.served, source.archive.file), 'other bytes');
  rmSync(join(s.work, 'downloads'), { recursive: true });
  const bad = s.sh(aihubStartScript(source, { kind: 'drill', version: source.version }, '20261206T120002Z', s.work));
  assert.ok(bad.stdout.includes('@pf\terror\tsha'), bad.stdout.join('\n'));
  assert.equal(started(bad.stdout), undefined);
  assert.equal(existsSync(join(s.work, 'downloads', source.archive.file)), false);
  assert.equal(parseAihubCheck(s.sh(aihubCheckScript(s.work)).stdout, s.work).run?.log, first, 'the current run is still the first');
});

test('a run whose process is gone without an exit line is lost; a missing log is gone', { timeout: 10_000 }, t => {
  const s = server(t);
  mkdirSync(join(s.work, 'runs'), { recursive: true });
  const log = `${s.work}/runs/20261206T120000Z-upgrade-0.3.0-beta.1.log`;
  writeFileSync(log, '== step 6: load + swap ==\n');
  writeFileSync(join(s.work, 'current'), `upgrade\t0.3.0-beta.1\t${log}\t999999\n`);
  assert.deepEqual(parseAihubCheck(s.sh(aihubCheckScript(s.work)).stdout, s.work).run, { kind: 'upgrade', version: '0.3.0-beta.1', log, state: 'lost' });
  const followed = parseAihubFollow(s.sh(aihubFollowScript(log, 0, s.work)).stdout);
  assert.deepEqual(followed, { gone: false, lines: ['== step 6: load + swap =='], total: 1, alive: false });
  assert.equal(parseAihubFollow(s.sh(aihubFollowScript(`${s.work}/runs/none.log`, 0, s.work)).stdout).gone, true);
  assert.throws(() => aihubFollowScript(`${s.work}/runs/x;rm.log`, 0, s.work));
  assert.throws(() => aihubFollowScript('/etc/passwd', 0, s.work));
});

test('deployReason takes the FAILED reason first, else the last deploy: line', { timeout: 5000 }, () => {
  assert.equal(deployReason(['x', 'deploy: FAILED at step 0: no container named aihub', 'deploy: the service was never interrupted']), 'no container named aihub');
  assert.equal(deployReason(['deploy: --confirm needs a value', 'deploy: deploy lock held']), 'deploy lock held');
  assert.equal(deployReason(['nothing']), undefined);
  assert.equal(deployLine('== step 9: x =='), undefined);
  assert.equal(deployLine('@plan\tBad\tx'), undefined);
});
