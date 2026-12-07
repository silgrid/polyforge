// carries: apps/workstation/service/env-rebuild.ts, apps/workstation/service/station.ts
// 重建环境 against fakes only — git, docker and pi are shell scripts that keep what they did in their directory, mise is
// the scripted fixtures/mise-fake.mjs behind the real host-env module, and system packages, harnesses and the health
// check are stand-ins with the same calls (each module's own call is tested beside it). Nothing reaches the network,
// apt, a real docker or this host's harnesses.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, truncate, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { environmentFile, environmentFormat, snapshotFormat } from '../env-declaration.ts';
import { createEnvRebuild, treeDigest } from '../env-rebuild.ts';
import type { RebuildView } from '../env-rebuild.ts';
import { createHostEnv } from '../host-env.ts';
import type { HealthRunView } from '../host-health.ts';
import { HttpError } from '../http.ts';
import type { Data } from '../http.ts';
import { createStation } from '../station.ts';
import type { PackageRow, SystemPackagesJob } from '../system-packages.ts';

const unix = { skip: process.platform !== 'linux' && 'needs Linux (sh)', timeout: 60_000 };
const verify = () => {};
const fakeMise = fileURLToPath(new URL('./fixtures/mise-fake.mjs', import.meta.url));
const pulled = `sha256:${'1'.repeat(64)}`;
const other = `sha256:${'2'.repeat(64)}`;
const carried = `sha256:${'3'.repeat(64)}`;

/**
 * Fake git, docker and pi in `dir`: every call is a line of `dir/calls`, and its name a line of `dir/leaks` when it was
 * given the station's password; their state is files under `dir`.
 */
function fakeBins(dir: string) {
  const at = (name: string) => join(dir, name);
  writeFileSync(at('calls'), '');
  // git clone -- <url> <dir>: copies `templates/<last part of url>` (a repository's files) and records the origin;
  // a url with `denied` fails as ssh does without a key, one with `hostkey` as ssh does for a server it does not know.
  // git -C <dir> remote get-url origin: the recorded origin.
  writeFileSync(at('git'), `#!/bin/sh
D='${dir}'
printf 'git %s\\n' "$*" >> "$D/calls"
[ -z "\${PF_STATION_PASSWORD+x}" ] || echo git >> "$D/leaks"
if [ "$1" = clone ]; then
  url=$3; target=$4
  case "$url" in *denied*) echo "git@host: Permission denied (publickey)." >&2; echo "fatal: Could not read from remote repository." >&2; exit 128;; esac
  case "$url" in *hostkey*) echo "Host key verification failed." >&2; echo "fatal: Could not read from remote repository." >&2; exit 128;; esac
  mkdir -p "$target/.git"
  name=\${url##*/}
  if [ -d "$D/templates/$name" ]; then cp -R "$D/templates/$name/." "$target/"; fi
  printf '%s' "$url" > "$target/.git/origin"
  echo "Cloning into '$target'..." >&2
  exit 0
fi
if [ "$1" = -C ] && [ "$3" = remote ]; then
  if [ -f "$2/.git/origin" ]; then cat "$2/.git/origin"; echo; exit 0; fi
  echo "error: No such remote 'origin'" >&2; exit 2
fi
exit 9
`);
  // docker: images are files images/<ref with / and : as _> holding "<id> <json RepoDigests>"; `down` stops the engine.
  writeFileSync(at('docker'), `#!/bin/sh
D='${dir}'
printf 'docker %s\\n' "$*" >> "$D/calls"
[ -z "\${PF_STATION_PASSWORD+x}" ] || echo docker >> "$D/leaks"
key() { printf '%s' "$1" | tr '/:@' '___'; }
[ -e "$D/down" ] && { echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock." >&2; exit 1; }
case "$1" in
  version) echo 29.9.2;;
  image) f="$D/images/$(key "$5")"; [ -f "$f" ] || { echo "Error: No such image: $5" >&2; exit 1; }; cat "$f";;
  pull) [ -e "$D/pull-fails" ] && { echo "Error response from daemon: manifest unknown" >&2; exit 1; }
        echo "Pulling $2"; printf '%s ["%s"]\\n' "${pulled}" "$2" > "$D/images/$(key "$2")";;
  tag) cp "$D/images/$(key "$2")" "$D/images/$(key "$3")";;
  build) printf 'build cwd=%s\\n' "$(pwd)" >> "$D/calls"; echo "#1 DONE"; printf '%s []\\n' "${other}" > "$D/images/$(key "$3")";;
  *) exit 9;;
esac
`);
  // pi install <spec>: adds it to ~/.pi/agent/settings.json packages.
  writeFileSync(at('pi'), `#!/bin/sh
D='${dir}'
printf 'pi %s\\n' "$*" >> "$D/calls"
[ -z "\${PF_STATION_PASSWORD+x}" ] || echo pi >> "$D/leaks"
mkdir -p "$HOME/.pi/agent"
printf '{"packages":["%s"]}\\n' "$2" > "$HOME/.pi/agent/settings.json"
`);
  for (const name of ['git', 'docker', 'pi']) chmodSync(at(name), 0o755);
  return {
    bin: { git: at('git'), docker: at('docker'), sh: '/bin/sh' }, pi: at('pi'),
    calls: () => readFileSync(at('calls'), 'utf8').split('\n').filter(Boolean),
    image: (ref: string, id: string, digests: string[] = []) =>
      writeFileSync(join(dir, 'images', ref.replace(/[/:@]/g, '_')), `${id} ${JSON.stringify(digests)}\n`),
    set: (name: 'down' | 'pull-fails') => writeFileSync(at(name), ''),
  };
}

/** The repository files a clone of `name` gets, or the files of a repository already under .repo/. */
async function repoFiles(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
}

const declaration = {
  format: environmentFormat,
  systemPackages: ['jq', 'zstd'],
  images: [
    { ref: 'caddy:2.10.2-alpine', pull: `docker.io/library/caddy@${pulled}`, purpose: 'smoke' },
    { ref: 'redroid/redroid:15', pull: `redroid/redroid@${pulled}`, purpose: 'android' },
    { ref: 'lane-sshd:1', build: { context: 'tools/sshd', file: 'tools/sshd/Dockerfile' }, purpose: 'ssh e2e' },
    { ref: 'old-host:1', carry: true, id: carried, purpose: 'pinned' },
  ],
  harnesses: ['pi'],
  skills: [{ name: 'team-skill', path: 'skills/team-skill' }, { name: 'polyforge', path: 'skills/team-skill' }],
  piPackages: ['npm:@team/pi-tool@1.2.3'],
  claudePlugins: [{ name: 'helper', marketplace: 'team' }],
  setup: [{ id: 'marker', label: 'Marker file', check: 'test -f "$HOME/marker"', run: 'env > "$HOME/setup-env"; touch "$HOME/marker"; echo made' }],
  credentials: [{ name: 'github-ssh', purpose: 'clone' }],
};

async function fixture(t: TestContext, { projects = [] as { name: string; url: string }[], projectsError = undefined as string | undefined,
  supported = true, hold = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-env-rebuild-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const state = join(root, 'state');
  const workspace = join(root, 'ws');
  const fakes = join(root, 'fakes');
  await Promise.all([mkdir(join(home, '.fake-mise'), { recursive: true }), mkdir(state), mkdir(workspace), mkdir(join(fakes, 'images'), { recursive: true }),
    mkdir(join(fakes, 'templates'), { recursive: true })]);
  const fake = fakeBins(fakes);
  const mise = join(root, 'mise');
  await copyFile(fakeMise, mise);
  await chmod(mise, 0o755);
  const hostEnv = createHostEnv({ state, home, env: { PATH: '/usr/bin:/bin' }, mise, platform: 'linux', arch: 'x64' });
  t.after(() => hostEnv.close());
  // System packages: dpkg's verdict from a set; install adds to it (or fails a name in `unknown`).
  const installed = new Set(['jq']);
  const unknown = new Set<string>();
  const packageCalls: string[][] = [];
  let inspects = 0;
  const systemPackages = {
    async inspect(names: string[]) {
      inspects++;
      return supported ? { support: 'ok', rows: names.map((name): PackageRow => installed.has(name) ? { name, installed: true, version: '1.0' } : { name, installed: false }) }
        : { support: 'not-root', message: '装系统软件包需要以 root 运行的主机。', rows: names.map(name => ({ name, installed: false })) };
    },
    async install(names: string[], signal?: AbortSignal): Promise<SystemPackagesJob> {
      packageCalls.push(names);
      // `hold`: an apt run that goes on until the rebuild's cancel reaches it through `signal`.
      if (hold) {
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
        stopped.push('packages');
        return { id: 'j', action: 'install', names, trigger: 'page', step: 'install', state: 'cancelled', elapsedMs: 1, error: '已取消。', log: [] };
      }
      const bad = names.find(name => unknown.has(name));
      if (!bad) for (const name of names) installed.add(name);
      return { id: 'j', action: 'install', names, trigger: 'page', step: 'install', state: bad ? 'failed' : 'done', elapsedMs: 1,
        ...(bad ? { error: `Ubuntu 软件源里没有 ${bad}。` } : {}), log: [`Setting up ${names.join(' ')}`] };
    },
  };
  const ready = new Set<string>();
  const harnessCalls: string[] = [];
  const stopped: string[] = [];
  const harnesses = {
    ready: async (id: string) => ready.has(id),
    ensure: async (id: 'pi' | 'claude', signal?: AbortSignal) => {
      harnessCalls.push(id);
      if (hold) {
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
        stopped.push(`harness ${id}`);
        return { state: 'missing' };
      }
      ready.add(id);
      return { state: 'ready', version: '1.7.0' };
    },
    executable: (id: string) => ready.has(id) ? fake.pi : undefined,
  };
  let checks = 0;
  const health = { checked: async (): Promise<HealthRunView> => {
    checks++;
    return { id: `h${checks}`, state: 'done', startedAt: new Date().toISOString(), elapsedMs: 1,
      doctor: { ok: false, checks: [{ name: 'git identity', status: 'warn', detail: 'no user.name' }] } };
  } };
  const registered = [workspace];
  const rebuild = createEnvRebuild({ state, home, env: { PATH: '/usr/bin:/bin', HTTPS_PROXY: 'http://proxy.test:3128', PF_STATION_PASSWORD: 'x' },
    workspaces: () => registered, projectRepos: async () => ({ repos: projects, ...(projectsError ? { error: projectsError } : {}) }),
    systemPackages, hostEnv, harnesses, health, bin: fake.bin });
  t.after(() => rebuild.close());
  return { root, home, state, workspace, fakes, fake, rebuild, hostEnv, installed, unknown, packageCalls, ready, harnessCalls,
    checks: () => checks, registered, stopped, inspects: () => inspects };
}

async function settle(rebuild: { view(workspace: string): Promise<RebuildView> }, workspace: string, ms = 30_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const view = await rebuild.view(workspace);
    if (view.job && view.job.state !== 'running') return view;
    if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(view.job)}`);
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

const states = (view: RebuildView) => Object.fromEntries(view.items.map(item => [item.id, item.state]));

/** A repository under .repo/ with the full declaration, a .mise.toml and the skill directory. */
async function declaredRepo(workspace: string, name = 'app') {
  await repoFiles(join(workspace, '.repo', name), {
    [environmentFile]: JSON.stringify(declaration),
    '.mise.toml': '[tools]\nnode = "24"\ngo = ["1.26", "1.27.4"]\n',
    'skills/team-skill/SKILL.md': '# team skill\n',
    'tools/sshd/Dockerfile': 'FROM scratch\n',
  });
}

test('a repository declaring every kind lists each entry against this host, with the old host\'s versions beside it', unix, async t => {
  const { workspace, fake, rebuild } = await fixture(t);
  await declaredRepo(workspace);
  fake.image('caddy:2.10.2-alpine', other, [`caddy@${pulled}`]);
  fake.image('redroid/redroid:15', other, [`redroid/redroid@${other}`]);
  fake.image('old-host:1', other);
  await repoFiles(join(workspace, 'v02-import', 'abcdef01'), { 'environment-snapshot.json': JSON.stringify({
    format: snapshotFormat, takenAt: '2026-12-06T08:00:00Z', tools: { node: ['24.22.2'] }, systemPackages: { zstd: '1.5.5' },
    images: [{ ref: 'old-host:1', id: carried, repoDigests: [] }], harnesses: { pi: '1.5.0' } }) });
  const view = await rebuild.view(workspace);
  assert.deepEqual(view.repos, [{ name: 'app', declared: true, tools: true }]);
  assert.deepEqual(states(view), {
    'package:jq': 'present', 'package:zstd': 'missing',
    'tool:node@24': 'missing', 'tool:go@1.26': 'missing', 'tool:go@1.27.4': 'missing',
    'setup:app/marker': 'check',
    'image:caddy:2.10.2-alpine': 'present', 'image:redroid/redroid:15': 'different', 'image:lane-sshd:1': 'missing', 'image:old-host:1': 'manual',
    'harness:pi': 'missing', 'skill:team-skill': 'missing', 'skill:polyforge': 'manual', 'pi:npm:@team/pi-tool@1.2.3': 'missing',
    'plugin:helper@team': 'manual',
  });
  // Grouped in the run's order.
  assert.deepEqual([...new Set(view.items.map(item => item.group))], ['packages', 'tools', 'setup', 'images', 'harnesses', 'skills', 'pi', 'manual']);
  const item = (id: string) => view.items.find(entry => entry.id === id)!;
  assert.equal(item('package:zstd').old, '1.5.5');
  assert.equal(item('tool:node@24').old, '24.22.2');
  assert.equal(item('harness:pi').old, '1.5.0');
  assert.equal(item('setup:app/marker').command, '# 检查\ntest -f "$HOME/marker"\n# 执行\nenv > "$HOME/setup-env"; touch "$HOME/marker"; echo made');
  assert.match(item('image:old-host:1').detail ?? '', /^需从旧主机搬/);
  assert.match(item('skill:polyforge').detail ?? '', /主机自带/);
  assert.match(item('plugin:helper@team').detail ?? '', /\/plugin/);
  assert.equal(item('image:lane-sshd:1').command, 'docker build -t lane-sshd:1 -f tools/sshd/Dockerfile tools/sshd');
  assert.deepEqual(view.credentials, [{ name: 'github-ssh', purpose: 'clone', repos: ['app'] }]);
  assert.deepEqual(view.snapshot, { package: 'abcdef01', takenAt: '2026-12-06T08:00:00Z' });
  assert.match(view.plan, /^[0-9a-f]{64}$/);
  // Listing ran no declared command: no setup check, no clone, no build.
  assert.ok(!fake.calls().some(line => /^docker (pull|build|tag)|^git clone|^pi /.test(line)), fake.calls().join('\n'));
  assert.equal(existsSync(join(workspace, '..', 'home', 'marker')), false);
});

test('a run installs what is missing in order, skips what is there and what is unticked, then checks the host; a second run skips all', unix, async t => {
  const { workspace, home, fakes, fake, rebuild, packageCalls, harnessCalls, checks } = await fixture(t);
  await declaredRepo(workspace);
  fake.image('redroid/redroid:15', other, [`redroid/redroid@${other}`]);
  const listed = await rebuild.view(workspace);
  const started = await rebuild.act({ action: 'run', workspace, plan: listed.plan, skip: ['tool:go@1.26'] }, verify);
  assert.equal((started as RebuildView).job?.state, 'running');
  await assert.rejects(rebuild.act({ action: 'run', workspace, plan: listed.plan, skip: [] }, verify),
    (error: unknown) => error instanceof HttpError && error.status === 409 && error.extra.code === 'operation-in-progress');
  const done = await settle(rebuild, workspace);
  const job = done.job!;
  assert.equal(job.state, 'done', JSON.stringify(job, null, 1));
  const result = Object.fromEntries(job.results.map(row => [row.id, [row.state, row.message]]));
  assert.deepEqual(result['package:jq'], ['skipped', '已有，跳过。']);
  assert.deepEqual(result['package:zstd'], ['done', undefined]);
  assert.deepEqual(result['tool:go@1.26'], ['skipped', '没有勾选。']);
  assert.deepEqual(result['tool:node@24'], ['done', undefined]);
  assert.equal(result['image:old-host:1'][0], 'skipped');
  assert.match(result['image:old-host:1'][1] ?? '', /^需从旧主机搬/);
  assert.equal(result['harness:pi'][0], 'done');
  assert.deepEqual(packageCalls, [['zstd']]);
  assert.deepEqual(harnessCalls, ['pi']);
  assert.equal(checks(), 1);
  assert.equal(job.health?.doctor?.checks[0].name, 'git identity');
  // Order: setup before the images (a declared builder is what a build needs), harness before its packages.
  const calls = fake.calls().filter(line => /^(docker (pull|tag|build)|pi )/.test(line));
  assert.deepEqual(calls.map(line => line.split(' ').slice(0, 2).join(' ')),
    ['docker pull', 'docker tag', 'docker pull', 'docker tag', 'docker build', 'pi install']);
  assert.ok(fake.calls().includes(`docker build -t lane-sshd:1 -f ${join(workspace, '.repo', 'app', 'tools/sshd/Dockerfile')} ${join(workspace, '.repo', 'app', 'tools/sshd')}`));
  assert.ok(fake.calls().includes(`build cwd=${join(workspace, '.repo', 'app')}`));
  assert.ok(existsSync(join(home, 'marker')));
  assert.ok(job.log.includes('made'), job.log.join('\n'));
  const skill = join(workspace, '.repo', 'app', 'skills', 'team-skill');
  for (const target of [join(home, '.claude', 'skills', 'team-skill'), join(home, '.pi', 'agent', 'skills', 'team-skill')]) {
    assert.equal(treeDigest(target), treeDigest(skill));
  }
  assert.ok(!existsSync(join(home, '.claude', 'skills', 'polyforge')));
  // The mise toolchains were installed without the global config.
  assert.ok(!existsSync(join(home, '.config', 'mise', 'config.toml')));
  // A second look: everything the run did is there now; the unticked toolchain still is not.
  const after = await rebuild.view(workspace);
  const missing = after.items.filter(item => item.state === 'missing' || item.state === 'different').map(item => item.id);
  assert.deepEqual(missing, ['tool:go@1.26']);
  const again = await rebuild.act({ action: 'run', workspace, plan: after.plan, skip: [] }, verify);
  assert.ok('job' in again);
  const second = (await settle(rebuild, workspace)).job!;
  assert.equal(second.state, 'done');
  const marker = second.results.find(row => row.id === 'setup:app/marker')!;
  assert.deepEqual([marker.state, marker.message], ['done', '检查通过，已有，跳过。']);
  assert.ok(second.results.filter(row => row.id !== 'tool:go@1.26' && row.id !== 'setup:app/marker')
    .every(row => row.state === 'skipped'), JSON.stringify(second.results));
  assert.equal(fake.calls().filter(line => line.startsWith('docker pull')).length, 2);
  // The station's password reached no command: not the setup, not git, docker or pi (the fixture's env carries it).
  assert.equal(existsSync(join(fakes, 'leaks')) ? readFileSync(join(fakes, 'leaks'), 'utf8') : '', '');
  const setupEnv = readFileSync(join(home, 'setup-env'), 'utf8');
  assert.match(setupEnv, /^HTTPS_PROXY=http:\/\/proxy\.test:3128$/m);
  assert.doesNotMatch(setupEnv, /PF_STATION_PASSWORD/);
});

test('a skill that cannot be read, in the repository or where it is installed, is a manual entry with why; the rest of the list stands', unix, async t => {
  const { workspace, home, rebuild } = await fixture(t);
  await repoFiles(join(workspace, '.repo', 'app'), { [environmentFile]: JSON.stringify({ format: environmentFormat,
    skills: [{ name: 'huge', path: 'skills/huge' }, { name: 'kept', path: 'skills/kept' }, { name: 'fine', path: 'skills/fine' }] }),
  'skills/huge/SKILL.md': '# huge\n', 'skills/kept/SKILL.md': '# kept\n', 'skills/fine/SKILL.md': '# fine\n' });
  // A file no read can take (as root too, where modes do not stop a read): sparse, past 2 GiB.
  const sparse = async (file: string) => { await writeFile(file, ''); await truncate(file, 3 * 1024 ** 3); };
  await sparse(join(workspace, '.repo', 'app', 'skills', 'huge', 'blob.bin'));
  await repoFiles(join(home, '.claude', 'skills', 'kept'), { 'SKILL.md': '# kept\n' });
  await sparse(join(home, '.claude', 'skills', 'kept', 'blob.bin'));
  const view = await rebuild.view(workspace);
  assert.deepEqual(states(view), { 'skill:huge': 'manual', 'skill:kept': 'manual', 'skill:fine': 'missing' });
  const item = (id: string) => view.items.find(row => row.id === id)!;
  assert.match(item('skill:huge').detail ?? '', /读不了仓库里的 skills\/huge/);
  assert.match(item('skill:kept').detail ?? '', /读不了 ~\/\.claude\/skills\/kept/);
  assert.doesNotMatch(JSON.stringify(view), new RegExp(home));
});

test('a run first removes the copies a skill install killed half way left beside the skills, nothing else there', unix, async t => {
  const { workspace, home, rebuild } = await fixture(t);
  await repoFiles(join(workspace, '.repo', 'app'), { [environmentFile]: JSON.stringify({ format: environmentFormat, systemPackages: ['jq'] }) });
  const left = '.team-skill.pf-rebuild-0b5e6f1c-3d2a-4c8e-9f7a-1234567890ab';
  for (const parent of [join(home, '.claude', 'skills'), join(home, '.pi', 'agent', 'skills')]) {
    await repoFiles(parent, { [`${left}/SKILL.md`]: '# half\n', 'team-skill/SKILL.md': '# kept\n', '.notes/x': 'kept\n',
      '.team-skill.pf-rebuild-later': 'not one of ours\n' });
  }
  const view = await rebuild.view(workspace);
  await rebuild.act({ action: 'run', workspace, plan: view.plan, skip: [] }, verify);
  assert.equal((await settle(rebuild, workspace)).job?.state, 'done');
  for (const parent of [join(home, '.claude', 'skills'), join(home, '.pi', 'agent', 'skills')]) {
    assert.deepEqual((await readdir(parent)).sort(), ['.notes', '.team-skill.pf-rebuild-later', 'team-skill'], parent);
  }
});

test('a fresh workspace: the missing project repos are cloned first with the host\'s credentials; what they declare waits for the next look', unix, async t => {
  const { workspace, fakes, fake, rebuild } = await fixture(t, { projects: [{ name: 'app', url: 'file:///srv/git/app' },
    { name: 'locked', url: 'git@example.test:team/denied' }, { name: 'here', url: 'file:///srv/git/here' },
    { name: 'unknown', url: 'git@unknown.test:team/hostkey' }, { name: 'token', url: 'https://bob:tok3n-secret@example.test/team/denied' }] });
  await repoFiles(join(fakes, 'templates', 'app'), { [environmentFile]: JSON.stringify({ format: environmentFormat, systemPackages: ['zstd'] }) });
  // `here` exists with another origin: the owner's to sort out, never overwritten.
  await repoFiles(join(workspace, '.repo', 'here', '.git'), { origin: 'file:///elsewhere/here' });
  const view = await rebuild.view(workspace);
  assert.deepEqual(states(view), { 'clone:app': 'missing', 'clone:locked': 'missing', 'clone:here': 'manual', 'clone:unknown': 'missing',
    'clone:token': 'missing' });
  assert.equal(view.items[0].command, 'git clone file:///srv/git/app .repo/app');
  // A url's credentials are never shown: not in the list, its plan, the results or the log.
  assert.equal(view.items.find(item => item.id === 'clone:token')!.command, "git clone 'https://***@example.test/team/denied' .repo/token");
  assert.doesNotMatch(JSON.stringify(view), /tok3n/);
  assert.match(view.items.find(item => item.id === 'clone:here')!.detail ?? '', /origin 是 file:\/\/\/elsewhere\/here/);
  await rebuild.act({ action: 'run', workspace, plan: view.plan, skip: [] }, verify);
  const job = (await settle(rebuild, workspace)).job!;
  assert.equal(job.state, 'failed');
  assert.deepEqual(job.cloned, ['app']);
  const locked = job.results.find(row => row.id === 'clone:locked')!;
  assert.equal(locked.state, 'failed');
  assert.equal(locked.message, '克隆 locked 被拒绝：主机的 git 凭据访问不了 git@example.test:team/denied（缺 SSH 密钥或 gh 登录）。登录后重试。');
  // A server whose host key this host does not know yet: said so, with the command that shows the key to confirm.
  assert.equal(job.results.find(row => row.id === 'clone:unknown')!.message,
    '克隆 unknown 失败：主机还不认识 unknown.test 的主机密钥。请先在终端执行一次 ssh -T git@unknown.test，核对并确认密钥后重试。');
  assert.equal(job.results.find(row => row.id === 'clone:token')!.message,
    '克隆 token 被拒绝：主机的 git 凭据访问不了 https://***@example.test/team/denied（缺 SSH 密钥或 gh 登录）。登录后重试。');
  assert.doesNotMatch(JSON.stringify(await rebuild.view(workspace)), /tok3n/);
  // No half clone is left under the real name or beside it.
  assert.deepEqual((await readdir(join(workspace, '.repo'))).sort(), ['app', 'here']);
  // The cloned repository's declaration was not run; it is listed now.
  assert.ok(!job.results.some(row => row.id === 'package:zstd'));
  const next = await rebuild.view(workspace);
  assert.deepEqual(states(next), { 'clone:app': 'present', 'clone:locked': 'missing', 'clone:here': 'manual', 'clone:unknown': 'missing',
    'clone:token': 'missing', 'package:zstd': 'missing' });
  assert.ok(fake.calls().some(line => line.startsWith('git clone -- file:///srv/git/app ')));
  // The clones and origin checks ran without the station's password.
  assert.equal(existsSync(join(fakes, 'leaks')) ? readFileSync(join(fakes, 'leaks'), 'utf8') : '', '');
});

test('the plan the page saw is the one that runs: a changed list, an unknown workspace and a bad body are refused', unix, async t => {
  const { workspace, rebuild, registered, root } = await fixture(t);
  await declaredRepo(workspace);
  const view = await rebuild.view(workspace);
  // A setup command edited after the page listed it.
  const file = join(workspace, '.repo', 'app', environmentFile);
  writeFileSync(file, readFileSync(file, 'utf8').replace('echo made', 'echo changed'));
  const changed = await refused(rebuild.act({ action: 'run', workspace, plan: view.plan, skip: [] }, verify));
  assert.deepEqual([changed.status, changed.extra.code], [409, 'plan-changed']);
  const other = join(root, 'other');
  assert.deepEqual([(await refused(rebuild.act({ action: 'run', workspace: other, plan: view.plan, skip: [] }, verify))).status], [404]);
  await assert.rejects(rebuild.view(other));
  registered.length = 0;
  assert.equal((await refused(rebuild.act({ action: 'run', workspace, plan: view.plan, skip: [] }, verify))).status, 404);
  registered.push(workspace);
  for (const body of [{ action: 'run', workspace, plan: view.plan }, { action: 'run', workspace, plan: view.plan, skip: [1] },
    { action: 'run', workspace, plan: view.plan, skip: [], extra: 1 }, { action: 'go' }, { action: 'cancel', workspace }]) {
    assert.equal((await refused(rebuild.act(body, verify))).status, 400, JSON.stringify(body));
  }
  assert.equal((await refused(rebuild.act({ action: 'cancel' }, verify))).extra.code, 'no-job');
});

test('a host that cannot install says why per entry: no root for packages, an engine that is off for images; a broken declaration names its field', unix, async t => {
  const { workspace, fake, rebuild } = await fixture(t, { supported: false, projectsError: '读不到项目 x 的仓库列表，它们缺的仓库没有列出。' });
  await declaredRepo(workspace);
  await repoFiles(join(workspace, '.repo', 'broken'), { [environmentFile]: JSON.stringify({ format: environmentFormat, images: [{ ref: 'x' }] }) });
  fake.set('down');
  const view = await rebuild.view(workspace);
  assert.equal(view.projectsError, '读不到项目 x 的仓库列表，它们缺的仓库没有列出。');
  const broken = view.repos.find(repo => repo.name === 'broken')!;
  assert.match(broken.error ?? '', /images\[0\]/);
  const item = (id: string) => view.items.find(entry => entry.id === id)!;
  assert.deepEqual([item('package:zstd').state, item('package:zstd').detail], ['manual', '装系统软件包需要以 root 运行的主机。']);
  assert.deepEqual([item('image:lane-sshd:1').state, item('image:lane-sshd:1').detail],
    ['manual', '容器引擎没有运行：先在 设置 › 开发环境 › 容器引擎 打开它。']);
});

test('cancel stops the running setup command and the rest; the next run starts over and skips what is there', unix, async t => {
  const { workspace, rebuild, home, checks } = await fixture(t);
  await repoFiles(join(workspace, '.repo', 'app'), { [environmentFile]: JSON.stringify({ format: environmentFormat, setup: [
    { id: 'slow', label: 'Slow', check: 'test -f "$HOME/slow"', run: 'echo $$ > "$HOME/slow.pid"; sleep 30; touch "$HOME/slow"' },
    { id: 'after', label: 'After', check: 'false', run: 'true' }] }) });
  const view = await rebuild.view(workspace);
  await rebuild.act({ action: 'run', workspace, plan: view.plan, skip: [] }, verify);
  // The shell creates the file before echo writes it: an empty or partial read would name pid 0 (this process group).
  let pid = 0;
  for (let i = 0; i < 400 && !pid; i++) {
    const text = existsSync(join(home, 'slow.pid')) ? readFileSync(join(home, 'slow.pid'), 'utf8') : '';
    if (/^\d+\n$/.test(text)) pid = Number(text);
    else await delay(25);
  }
  assert.ok(pid > 1, 'the setup command never recorded its pid');
  const cancelled = await rebuild.act({ action: 'cancel' }, verify) as { job: { state: string; results: { id: string; state: string }[] } };
  assert.equal(cancelled.job.state, 'cancelled');
  assert.equal(rebuild.busy, false, 'a cancelled run lets maintenance go');
  assert.deepEqual(cancelled.job.results.map(row => row.state), ['cancelled', 'cancelled']);
  assert.equal(checks(), 0);
  // The cancel answers once the command closed: it is reaped by then.
  assert.throws(() => process.kill(pid, 0));
});

test('cancel reaches the steps other modules run: a toolchain install, the apt run and a harness install stop at once', unix, async t => {
  // A toolchain: the real host-env, its fake mise holding the download until killed.
  const tools = await fixture(t);
  await repoFiles(join(tools.workspace, '.repo', 'app'), { '.mise.toml': '[tools]\nnode = "24"\n' });
  await writeFile(join(tools.home, '.fake-mise', 'hold'), '');
  const listed = await tools.rebuild.view(tools.workspace);
  await tools.rebuild.act({ action: 'run', workspace: tools.workspace, plan: listed.plan, skip: [] }, verify);
  for (let i = 0; i < 400 && !existsSync(join(tools.home, '.fake-mise', 'child.pid')); i++) await delay(25);
  assert.ok(existsSync(join(tools.home, '.fake-mise', 'child.pid')), 'mise never started its download');
  const started = Date.now();
  const cancelled = await tools.rebuild.act({ action: 'cancel' }, verify) as { job: { state: string; results: { state: string }[] } };
  assert.ok(Date.now() - started < 5000, `cancel took ${Date.now() - started} ms`);
  assert.deepEqual([cancelled.job.state, cancelled.job.results.map(row => row.state)], ['cancelled', ['cancelled']]);
  // The job the rebuild started was cancelled as its page's 取消 would; nothing else ran after it.
  assert.equal((await tools.hostEnv.status()).job?.state, 'cancelled');
  assert.equal(tools.checks(), 0);

  // The apt run and a harness install, each held until the rebuild's cancel reaches it.
  for (const [declared, which] of [[{ systemPackages: ['zstd'] }, 'packages'], [{ harnesses: ['pi'] }, 'harness pi']] as const) {
    const held = await fixture(t, { hold: true });
    await repoFiles(join(held.workspace, '.repo', 'app'), { [environmentFile]: JSON.stringify({ format: environmentFormat, ...declared }) });
    const view = await held.rebuild.view(held.workspace);
    await held.rebuild.act({ action: 'run', workspace: held.workspace, plan: view.plan, skip: [] }, verify);
    for (let i = 0; i < 200 && !(held.packageCalls.length || held.harnessCalls.length); i++) await delay(25);
    // The page polls while the rebuild runs: the list it ran is served again with the job, nothing is inspected anew.
    const [inspects, calls] = [held.inspects(), held.fake.calls().length];
    for (let i = 0; i < 3; i++) {
      const polled = await held.rebuild.view(held.workspace);
      assert.deepEqual([polled.plan, polled.items, polled.job?.state], [view.plan, view.items, 'running'], which);
    }
    assert.deepEqual([held.inspects(), held.fake.calls().length], [inspects, calls], which);
    const job = await held.rebuild.act({ action: 'cancel' }, verify) as { job: { state: string } };
    assert.equal(job.job.state, 'cancelled', which);
    assert.deepEqual(held.stopped, [which]);
  }
});

test('the station serves /api/host/rebuild to a signed-in page only, for a registered workspace (station.ts)', { ...unix, timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-env-rebuild-station-'));
  const previous = process.env.HOME;
  process.env.HOME = join(root, 'home');
  t.after(async () => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'home'));
  await mkdir(join(root, 'workspace'));
  const origin = 'https://station.test';
  const password = 'fixture password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_WORKSPACE: join(root, 'workspace'),
    PF_STATION_STATE: join(root, 'state'), PF_STATION_PF: '/nonexistent/pf' });
  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('Unexpected agent launch'); } };
  const station = createStation(config, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  const port = (station.server.address() as AddressInfo).port;
  const api = (path: string, cookie = '', data?: object, from = origin) => new Promise<{ code: number; body: Data; cookie: string }>((done, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', headers: {
      host: config.origin.host, origin: from, cookie, ...(data && { 'content-type': 'application/json' }),
    } }, res => {
      let raw = '';
      res.setEncoding('utf8').on('data', chunk => { raw += chunk; });
      res.on('end', () => done({ code: res.statusCode!, body: JSON.parse(raw), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] ?? '' }));
    });
    req.on('error', reject).end(data ? JSON.stringify(data) : undefined);
  });
  const path = `/api/host/rebuild?workspace=${encodeURIComponent(join(root, 'workspace', 'a'))}`;
  assert.equal((await api(path)).code, 401);
  assert.equal((await api('/api/host/rebuild', '', { action: 'cancel' })).code, 401);
  const { cookie } = await api('/api/web-auth', '', { password });
  assert.equal((await api('/api/host/rebuild', cookie)).code, 400);
  assert.equal((await api(`${path}&x=1`, cookie)).code, 400);
  assert.equal((await api(path, cookie)).code, 404);
  assert.equal((await api('/api/host/rebuild', cookie, { action: 'cancel' }, 'https://elsewhere.test')).code, 403);
  assert.deepEqual([(await api('/api/host/rebuild', cookie, { action: 'cancel' })).code], [409]);
});
