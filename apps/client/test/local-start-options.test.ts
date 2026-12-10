import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { channelOf } from '../src/main/channel.ts';
import { HostBase } from '../src/main/host-base.ts';
import { LOCAL_ADOPTING, LOCAL_HAND_FAILED, LOCAL_HANDING, LOCAL_REPLACING, LocalHandError, LocalWorkstation, localStartOptions, startKiri, STOP_GRACE_SECONDS,
  STOP_TIMEOUT_MS, stopArgs } from '../src/main/local-workstation.ts';
import { runtimeFiles } from '../src/main/kiri-runtime.ts';

const noChannel = (dir: string) => new HostBase({ dir: join(dir, 'host-base'), envelopeFetch: async () => { throw new Error('offline'); },
  rangeFetch: async () => { throw new Error('offline'); }, channel: () => channelOf('rc') });

test('the Mac host starts the base it downloaded (userData/host-base) with host-image.json and the built-in AIHub on by default', () => {
  const runtime = { dockerPath: '/app/Kiri.app/Contents/Resources/bin/docker', endpoint: 'unix:///Users/me/.kiri/docker.sock' };
  const data = '/Users/me/Library/Application Support/polyforge-client';
  const files = { base: `${data}/host-base/base.json`, archive: `${data}/host-base/${'a'.repeat(64)}.tar.zst` };
  assert.deepEqual(localStartOptions(files, data, runtime, 'secret', { login: 'alice', name: 'Alice' }, false), {
    base: `${data}/host-base/base.json`,
    archive: `${data}/host-base/${'a'.repeat(64)}.tar.zst`,
    hostImage: '/Users/me/Library/Application Support/polyforge-client/host-image.json',
    dockerPath: runtime.dockerPath, endpoint: runtime.endpoint,
    password: 'secret', owner: { login: 'alice', name: 'Alice' }, aihubDefault: true, dev: false,
  });
  assert.equal(localStartOptions(files, '/u', runtime, 'secret', undefined, false).aihubDefault, true);
  // A 开发版 app's host is a 开发版 host: start.mjs gives its container PF_STATION_DEV=1.
  assert.equal(localStartOptions(files, '/u', runtime, 'secret', undefined, true).dev, true);
});

test('the local host needs start.mjs, release.json and the Kiri runtime; no host image (it comes from the channel)', async t => {
  const resources = await mkdtemp(join(tmpdir(), 'pf-local-files-'));
  t.after(() => rm(resources, { recursive: true, force: true }));
  const kiri = join(resources, 'kiri');
  await mkdir(kiri, { recursive: true });
  const userData = join(resources, 'user-data');
  const host = new LocalWorkstation(resources, userData, resources, true, noChannel(userData));
  assert.equal(new LocalWorkstation(resources, userData, resources, false, noChannel(userData)).unavailable(), '本机仅支持 Mac ARM64 安装包。');
  // A dev.30 package's bundled image alone (kiri/base/) is not this package's layout.
  await mkdir(join(kiri, 'base'));
  await writeFile(join(kiri, 'base', 'base.json'), '');
  await writeFile(join(kiri, 'base', 'base.tar.zst'), '');
  for (const file of ['start.mjs', 'release.json']) {
    assert.equal(host.unavailable(), '此安装包不支持本机。');
    await writeFile(join(kiri, file), '');
  }
  assert.equal(host.unavailable(), '此安装包不含本地运行环境。');
  for (const file of runtimeFiles) await writeFile(join(kiri, file), '');
  assert.equal(host.unavailable(), null);
  assert.equal(host.imageOutcome, null);
});

test('the local host stops with stage 0\'s grace: docker stop --time 90, and the CLI waits longer than that', () => {
  assert.equal(STOP_GRACE_SECONDS, 90);
  assert.deepEqual(stopArgs('c0ffee'), ['container', 'stop', '--time', '90', 'c0ffee']);
  assert.ok(STOP_TIMEOUT_MS >= 100_000);
});

// start.mjs (workstation/kiri/start.mjs handVolumes) says on stderr when it hands the volumes to root and when that
// failed; startKiri turns the first into the container step's line and the second into its own sentence. Any other
// stderr stays out of the UI. A stand-in start.mjs writes the lines the way the real one does.
test('a start that hands the volumes to root shows a line while it runs and says what to do when it fails', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-local-hand-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'start.mjs'), `export async function startLocal(options) {
  if (options.hand) process.stderr.write('kiri-start hand-volumes\\n');
  await new Promise(resolve => setTimeout(resolve, 50));
  if (options.fail) {
    if (options.hand) process.stderr.write('kiri-start hand-volumes-failed\\n');
    throw new Error('Could not hand the volumes to the host user (root); start again to go on with it.');
  }
  process.stderr.write('kiri-start hand-volumes-x\\nkiri-start revert-error\\n');
  return { ok: true };
}
`);
  const run = async (options: object) => {
    const lines: string[] = [];
    try { return { result: await startKiri(dir, options, line => lines.push(line)), lines: lines.length }; }
    catch (error) { return { error, lines: lines.length }; }
  };
  assert.deepEqual(await run({}), { result: { ok: true }, lines: 0 });
  assert.deepEqual(await run({ hand: true }), { result: { ok: true }, lines: 1 });
  const failed = await run({ hand: true, fail: true });
  assert.ok(failed.error instanceof LocalHandError);
  assert.equal((failed.error as Error).message, LOCAL_HAND_FAILED);
  assert.equal(failed.lines, 1);
  // Another failure is not the handover's: the caller's general sentence.
  const other = await run({ fail: true });
  assert.ok(other.error instanceof Error && !(other.error instanceof LocalHandError));
  assert.equal(LOCAL_HANDING, '正在把本机数据交给新的主机用户 root（只做一次，数据多时要几分钟）…');
  assert.equal(LOCAL_HAND_FAILED, '本机数据没能全部交给新的主机用户 root，本机没有启动。点「重试」会接着做完（已交接的不再重做）；仍失败时请退出 Polyforge 后重新打开再试。');
});

// start.mjs (hostContainer) says when it finds the host running, left by the background mode or a crash: taken over, or
// replaced (a new image or configuration), which interrupts its sessions. startKiri turns each into the container step's
// line; nothing else of stderr reaches it.
test('a start that finds the host running says it takes it over, or that it restarts it', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-local-adopt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'start.mjs'), `export async function startLocal(options) {
  process.stderr.write(options.lines.join(''));
  return { ok: true };
}
`);
  const heard = async (lines: string[]) => {
    const said: string[] = [];
    await startKiri(dir, { lines }, line => said.push(line));
    return said;
  };
  assert.deepEqual(await heard(['kiri-start adopt\n']), [LOCAL_ADOPTING]);
  assert.deepEqual(await heard(['kiri-start replace-running\n', 'kiri-start hand-volumes\n']), [LOCAL_REPLACING, LOCAL_HANDING]);
  assert.deepEqual(await heard(['kiri-start adopted\n', 'kiri-start replace\n', 'kiri-start adopt-x\n']), []);
  assert.equal(LOCAL_ADOPTING, '正在接管后台运行的本机…');
  assert.equal(LOCAL_REPLACING, '本机正在后台运行，这个版本需要重启它，会话会短暂中断…');
});
