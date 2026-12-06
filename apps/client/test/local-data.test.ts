import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  backupName, exportFolder, exportVolumes, inspectLocal, LOCAL_EXPORT_BUSY, workspaceFolder, workspaceName,
} from '../src/main/local-data.ts';
import type { Docker } from '../src/main/local-data.ts';
import type { LocalExportPhase } from '../src/shared/local-workstation-bridge.ts';

const id = 'b'.repeat(64);
const image = `sha256:${'a'.repeat(64)}`;
const now = new Date('2026-12-01T07:45:12.345Z');
const file = 'polyforge-backup-20261201T074512Z.tar.gz';
const volumeMounts = (suffix = '') => [
  { Type: 'volume', Name: `polyforge-kiri-state${suffix}`, Destination: '/var/lib/polyforge/station', RW: true },
  { Type: 'volume', Name: `polyforge-kiri-workspace${suffix}`, Destination: '/workspace', RW: true },
  // kiri/start.mjs also binds the state volume's home to /root (HOME): not a data volume.
  { Type: 'bind', Source: '/var/lib/kiri/volumes/polyforge-kiri-state/_data/home', Destination: '/root', RW: true },
];

/** Polls `ready` every 5 ms; fails naming `what` after `ms`, so a missed step is a failure, not a hang. */
async function waitFor(ready: () => boolean, what: string, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) assert.fail(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

type Fake = {
  pause?: 'refused' | 'applied-then-error'; copy?: 'fail' | 'hang'; unpause?: 'fail'; paused?: boolean;
  mounts?: unknown[]; check?: 'fail';
};

/** An in-process Kiri Docker CLI: one running container, pause state, and a helper that writes into its bind mount. */
function fakeDocker(fake: Fake = {}) {
  const state = {
    paused: fake.paused ?? false, calls: [] as string[][], pausedDuringCopy: undefined as boolean | undefined,
    /** A 'hang' copy is listening for its abort: cancelling now reaches it. */
    copyHanging: false,
  };
  const docker: Docker = async (args, options = {}) => {
    state.calls.push(args);
    const [command, verb] = args;
    if (command === 'container' && verb === 'inspect') {
      assert.equal(args.at(-1), id);
      if (args[3] === '{{json .State.Paused}}') return JSON.stringify(state.paused);
      return JSON.stringify(['/polyforge-kiri-workstation', image, true, state.paused, fake.mounts ?? volumeMounts()]);
    }
    if (command === 'pause') {
      if (fake.pause === 'refused') throw new Error('docker --context kiri pause failed.');
      state.paused = true;
      if (fake.pause === 'applied-then-error') throw new Error('docker --context kiri pause failed.');
      return verb;
    }
    if (command === 'unpause') {
      if (fake.unpause === 'fail') throw new Error('docker --context kiri unpause failed.');
      state.paused = false;
      return verb;
    }
    if (command === 'container' && verb === 'rm') return args.at(-1)!;
    if (command === 'run') {
      const bind = args.find(arg => arg.startsWith('type=bind,'))!;
      const folder = /^type=bind,src=(.+),dst=\/to$/.exec(bind)![1];
      const [action, name] = args.slice(-2);
      if (action === 'check') {
        if (fake.check === 'fail') throw new Error('docker --context kiri run failed.');
        return '';
      }
      state.pausedDuringCopy = state.paused;
      await writeFile(join(folder, name), 'partial archive');
      if (fake.copy === 'fail') throw new Error('docker --context kiri run failed.');
      if (fake.copy === 'hang') {
        // Like execFile: a signal that aborted before we listen still ends the copy (the abort event fires only once).
        await new Promise((_resolve, reject) => {
          const signal = options.signal!;
          if (signal.aborted) return reject(new Error('aborted'));
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          state.copyHanging = true;
        });
      }
      await writeFile(join(folder, name), 'complete archive');
      return '';
    }
    throw new Error(`unexpected docker ${args.join(' ')}`);
  };
  return { docker, state };
}

async function fixture(fake: Fake = {}) {
  const home = await mkdtemp(join(tmpdir(), 'local-data-'));
  const folder = join(home, 'Backups, old');
  const target = join(home, 'Documents');
  await mkdir(folder);
  await mkdir(target);
  const phases: LocalExportPhase[] = [];
  const controller = new AbortController();
  const { docker, state } = fakeDocker(fake);
  const run = (to = target) => exportVolumes({ docker, id, folder: to, home, now, signal: controller.signal, phase: phase => phases.push(phase) });
  const commands = () => state.calls.map(args => args[0] === 'container' ? `${args[0]} ${args[1]}` : args[0]);
  return { home, target, folder, phases, controller, state, run, commands, listing: () => readdir(target) };
}

test('workspace names are one path segment of at most 64 characters, or null for the root', () => {
  for (const name of [null, 'demo', 'Demo Space', 'a'.repeat(64), '.hidden']) assert.ok(workspaceName(name), String(name));
  for (const name of ['', '.', '..', 'a/b', '/abs', 'a'.repeat(65), 'line\nbreak', 'nul\0', undefined, 3, {}]) {
    assert.ok(!workspaceName(name), JSON.stringify(name));
  }
});

test('the workspace folder is the directory in Kiri\'s Finder mount of the running container, never a link or a file', async () => {
  const home = await mkdtemp(join(tmpdir(), 'local-reveal-'));
  const root = join(home, 'Kiri', 'polyforge-kiri-workstation', 'workspace');
  await mkdir(join(root, 'demo'), { recursive: true });
  await writeFile(join(root, 'notes.txt'), '');
  await symlink(join(root, 'demo'), join(root, 'linked'));
  assert.equal(await workspaceFolder(home, null), root);
  assert.equal(await workspaceFolder(home, 'demo'), join(root, 'demo'));
  for (const name of ['notes.txt', 'linked', 'missing', '..', 'demo/..']) {
    assert.equal(await workspaceFolder(home, name), undefined, name);
  }
  // Kiri's mount is off or the container stopped: nothing under ~/Kiri.
  assert.equal(await workspaceFolder(await mkdtemp(join(tmpdir(), 'local-reveal-')), null), undefined);
});

test('the backup file name carries the UTC time to the second', () => {
  assert.equal(backupName(now), file);
});

test('an export folder must be a writable Mac folder whose path the --mount option can carry', async () => {
  const { home, target, folder } = await fixture();
  assert.deepEqual(await exportFolder(target, home), { dir: target });
  assert.deepEqual(await exportFolder(home, home), { dir: home });
  assert.match((await exportFolder(folder, home) as { message: string }).message, /逗号/);
  assert.match((await exportFolder(tmpdir(), home) as { message: string }).message, /个人文件夹或外接磁盘/);
  assert.match((await exportFolder(join(home, 'missing'), home) as { message: string }).message, /无法打开/);
  assert.match((await exportFolder('relative', home) as { message: string }).message, /无法打开/);
  await writeFile(join(home, 'plain'), '');
  assert.match((await exportFolder(join(home, 'plain'), home) as { message: string }).message, /无法写入/);
  // A link to a folder outside the home folder is judged by where it leads.
  await symlink(tmpdir(), join(home, 'outside'));
  assert.match((await exportFolder(join(home, 'outside'), home) as { message: string }).message, /个人文件夹或外接磁盘/);
  if (process.getuid?.() !== 0) {
    await chmod(target, 0o500);
    assert.match((await exportFolder(target, home) as { message: string }).message, /无法写入/);
  }
});

test('the local container must mount the host\'s state and workspace volumes', async () => {
  const { docker } = fakeDocker({ mounts: volumeMounts() });
  assert.deepEqual(await inspectLocal(docker, id), { name: 'polyforge-kiri-workstation', image, paused: false,
    volumes: { state: 'polyforge-kiri-state', workspace: 'polyforge-kiri-workspace' } });
  const [state, workspace] = volumeMounts();
  for (const mounts of [
    volumeMounts(`-${'1'.repeat(32)}`),
    [state, { ...workspace, Name: `polyforge-kiri-workspace-${'1'.repeat(32)}` }],
    [state, { ...workspace, Type: 'bind', Name: '' }],
    [state],
    [state, workspace, { ...workspace, Name: 'polyforge-kiri-workspace' }],
    [{ ...state, Name: 'polyforge-kiri-workspace' }, workspace],
  ]) {
    await assert.rejects(inspectLocal(fakeDocker({ mounts }).docker, id), JSON.stringify(mounts));
  }
});

test('an export pauses the host only while a read-only helper copies both volumes, then saves a 0600 archive', async () => {
  const f = await fixture();
  const result = await f.run();
  assert.deepEqual(result, { ok: true, file: join(f.target, file), bytes: 'complete archive'.length });
  assert.deepEqual(f.phases, ['preparing', 'pausing', 'copying', 'resuming', 'done']);
  assert.equal(await readFile(join(f.target, file), 'utf8'), 'complete archive');
  assert.equal((await stat(join(f.target, file))).mode & 0o777, 0o600);
  assert.deepEqual(await f.listing(), [file]);
  assert.equal(f.state.paused, false);
  assert.equal(f.state.pausedDuringCopy, true);
  assert.deepEqual(f.commands(), ['container inspect', 'run', 'pause', 'run', 'container inspect', 'unpause', 'container inspect']);
  const [check, copy] = f.state.calls.filter(args => args[0] === 'run');
  assert.deepEqual(check.slice(-2), ['check', `.${file}.partial`]);
  assert.deepEqual(copy.slice(-2), ['copy', `.${file}.partial`]);
  const helperName = copy[copy.indexOf('--name') + 1];
  assert.match(helperName, /^polyforge-kiri-export-[a-f0-9]{32}$/);
  assert.deepEqual(copy.slice(0, copy.indexOf(image) + 1), ['run', '--rm', '--name', helperName,
    '--label', `io.polyforge.kiri.export=${helperName.slice(-32)}`, '--platform', 'linux/arm64', '--pull', 'never',
    '--network', 'none', '--user', '0:0', '--entrypoint', '/usr/bin/timeout',
    '--mount', 'type=volume,src=polyforge-kiri-state,dst=/from/state,readonly',
    '--mount', 'type=volume,src=polyforge-kiri-workspace,dst=/from/workspace,readonly',
    '--mount', `type=bind,src=${f.target},dst=/to`, image]);
  assert.deepEqual(f.state.calls.find(args => args[0] === 'pause'), ['pause', id]);
});

test('cancelling the copy removes the helper and the partial file, then unpauses the host', async () => {
  const f = await fixture({ copy: 'hang' });
  const running = f.run();
  await waitFor(() => f.state.copyHanging, 'the helper copy to start');
  assert.equal(f.state.pausedDuringCopy, true);
  f.controller.abort();
  assert.deepEqual(await running, { ok: false, message: '导出已取消，未完成的文件已删除。' });
  assert.deepEqual(await f.listing(), []);
  assert.equal(f.state.paused, false);
  assert.ok(f.state.calls.some(args => args[0] === 'container' && args[1] === 'rm' && args[2] === '--force'));
  assert.deepEqual(f.phases, ['preparing', 'pausing', 'copying', 'resuming']);
});

test('a refused pause exports nothing; a pause that took effect despite an error is undone', async () => {
  const refused = await fixture({ pause: 'refused' });
  assert.deepEqual(await refused.run(), { ok: false, message: '无法暂停本机，未导出数据。' });
  assert.deepEqual(refused.commands(), ['container inspect', 'run', 'pause', 'container inspect']);
  assert.deepEqual(await refused.listing(), []);

  const applied = await fixture({ pause: 'applied-then-error' });
  assert.deepEqual(await applied.run(), { ok: false, message: '无法暂停本机，未导出数据。' });
  assert.deepEqual(applied.commands(), ['container inspect', 'run', 'pause', 'container inspect', 'unpause', 'container inspect']);
  assert.equal(applied.state.paused, false);
  assert.deepEqual(await applied.listing(), []);
});

test('a failed helper is removed with its partial file, and the host runs again', async () => {
  const f = await fixture({ copy: 'fail' });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.match((result as { message: string }).message, /导出失败，未完成的文件已删除/);
  assert.deepEqual(await f.listing(), []);
  assert.equal(f.state.paused, false);
  assert.deepEqual(f.commands(), ['container inspect', 'run', 'pause', 'run', 'container rm', 'container inspect', 'unpause', 'container inspect']);
});

test('a folder Kiri cannot write is found before the host pauses', async () => {
  const f = await fixture({ check: 'fail' });
  assert.deepEqual(await f.run(), { ok: false, message: '无法在所选文件夹中写入备份，未导出数据。' });
  assert.deepEqual(f.commands(), ['container inspect', 'run', 'container rm']);
  assert.equal(f.state.paused, false);
});

test('an unpause that keeps failing is reported after three attempts; the finished backup is kept', async () => {
  const f = await fixture({ unpause: 'fail' });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.match((result as { message: string }).message, /^备份已保存到 .*本机未能恢复运行，请退出并重新打开 Polyforge。$/);
  assert.equal(f.state.calls.filter(args => args[0] === 'unpause').length, 3);
  assert.deepEqual(await f.listing(), [file]);
});

test('an already paused host, an unusable folder or an existing name exports nothing and touches nothing', async () => {
  const paused = await fixture({ paused: true });
  assert.deepEqual(await paused.run(), { ok: false, message: LOCAL_EXPORT_BUSY });
  assert.deepEqual(paused.commands(), ['container inspect']);

  const comma = await fixture();
  assert.match((await comma.run(comma.folder) as { message: string }).message, /逗号/);
  assert.deepEqual(comma.state.calls, []);

  const taken = await fixture();
  await writeFile(join(taken.target, file), 'an older file');
  assert.match((await taken.run() as { message: string }).message, /同名文件/);
  assert.equal(await readFile(join(taken.target, file), 'utf8'), 'an older file');
  assert.deepEqual(taken.commands(), ['container inspect']);
});

// The helper's own script, run with this host's bash and GNU tar on /from and /to stand-ins: the built-in AIHub's
// snapshots, tailscaled's state (对外访问's node identity) and the container engine's directory (its binaries, images,
// volumes and layers) stay out; the hub's data and quarantine, the rest of state/tailscale and workspace paths of the
// same names go in.
test('the copy leaves out state/aihub/snapshots, state/tailscale/state and state/containers and nothing else', { skip: process.platform !== 'linux' && 'needs GNU tar' }, async () => {
  const f = await fixture();
  await f.run();
  const copy = f.state.calls.filter(args => args[0] === 'run')[1];
  const script = copy[copy.indexOf('-euc') + 1];
  const from = join(f.home, 'from');
  const to = join(f.home, 'to');
  const left = ['state/aihub/snapshots/20261202T000000Z-enable-0.3.0/aihub.db', 'state/tailscale/state/tailscaled.state',
    'state/containers/engine.json', 'state/containers/bin/0.3.0/kiri', 'state/containers/lib/layers/sha256-0', 'state/containers/home/volumes/data'];
  const files = [...left, 'state/aihub/data/aihub.db',
    'state/aihub/quarantine/20261202T000000Z-enable-0.3.0/aihub.db', 'state/polyforge-config/polyforge/cli.toml',
    'state/tailscale/station.json', 'state/tailscale/remote.json', 'state/tailscale/current', 'state/tailscale/bin/1.104.7/tailscale',
    'workspace/demo/state/aihub/snapshots/notes.md', 'workspace/demo/state/tailscale/state/notes.md', 'workspace/demo/state/containers/notes.md'];
  for (const name of files) {
    await mkdir(join(from, name, '..'), { recursive: true });
    await writeFile(join(from, name), name);
  }
  await mkdir(to);
  execFileSync('bash', ['-euc', script.replaceAll('/from', from).replaceAll('"/to/', `"${to}/`), 'kiri-export', 'copy', 'out.tar.gz']);
  const listed = execFileSync('tar', ['-tzf', join(to, 'out.tar.gz')], { encoding: 'utf8' }).split('\n').filter(name => name && !name.endsWith('/'));
  assert.deepEqual(listed.sort(), files.slice(left.length).sort());
});
