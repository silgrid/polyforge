// carries: apps/workstation/service/host-env.ts apps/workstation/service/station.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { createHostEnv, mirrors } from '../host-env.ts';
import type { HostEnvOptions, HostEnvStatus } from '../host-env.ts';
import { HttpError } from '../http.ts';
import type { Data } from '../http.ts';
import { createStation } from '../station.ts';

const fakeMise = fileURLToPath(new URL('./fixtures/mise-fake.mjs', import.meta.url));
const verify = () => {};

async function fixture(t: TestContext, options: Partial<HostEnvOptions> & { noMise?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-env-'));
  const home = join(root, 'home');
  const state = join(root, 'state');
  await Promise.all([mkdir(join(home, '.fake-mise'), { recursive: true }), mkdir(state), mkdir(join(root, 'bin'))]);
  const mise = join(root, 'bin', 'mise');
  if (!options.noMise) {
    // The service runs mise under a sanitized PATH: the fake names this Node, not whichever `env node` would find.
    const body = (await readFile(fakeMise, 'utf8')).replace(/^#!.*\n/, '');
    await writeFile(mise, `#!${process.execPath}\n${body}`, { mode: 0o755 });
  }
  const frames: Data[] = [];
  // The service's own environment: secrets and pf's XDG_CONFIG_HOME must not reach mise; proxies and TMPDIR do.
  const env = { GITHUB_TOKEN: 'ghp_secretsecretsecret', PF_STATION_PASSWORD: 'pw', XDG_CONFIG_HOME: join(root, 'pf-config'),
    HTTPS_PROXY: 'http://proxy.example:3128', TMPDIR: tmpdir(), PATH: '/somewhere/else' };
  const make = () => createHostEnv({ state, home, env, mise, platform: 'linux', arch: 'x64', broadcast: frame => frames.push(frame),
    timeouts: { stallMs: 5000 }, ...options });
  const hostEnv = make();
  t.after(async () => {
    await writeFile(join(home, '.fake-mise', 'release'), '').catch(() => {});
    await hostEnv.close();
    await rm(root, { recursive: true, force: true });
  });
  const ctl = (name: string, value = '') => writeFile(join(home, '.fake-mise', name), value);
  const calls = async () => (await readFile(join(home, '.fake-mise', 'calls'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { args: string[]; env: Record<string, string> });
  return { root, home, state, mise, hostEnv, frames, make, ctl, calls };
}

async function until(read: () => Promise<HostEnvStatus>, done: (status: HostEnvStatus) => boolean, what = 'the expected state') {
  let last: HostEnvStatus | undefined;
  for (let attempt = 0; attempt < 400; attempt++) {
    last = await read();
    if (done(last)) return last;
    await delay(25);
  }
  throw new Error(`Environment status never reached ${what}: ${JSON.stringify(last)}`);
}
const settled = (status: HostEnvStatus) => !!status.job && status.job.state !== 'running';
const tool = (status: HostEnvStatus, id: string) => status.tools.find(row => row.id === id)!;

test('a host without mise is read-only: 需要更新主机镜像, every change refused', async t => {
  const { hostEnv } = await fixture(t, { noMise: true });
  const status = await hostEnv.status();
  assert.equal(status.available, false);
  assert.match(status.issue ?? '', /^需要更新主机镜像/);
  assert.equal(status.mise, undefined);
  assert.deepEqual(status.tools.map(row => row.id), ['node', 'python', 'go', 'java', 'rust']);
  assert.ok(status.tools.every(row => row.installed.length === 0 && row.choices.some(choice => choice.recommended)));
  await assert.rejects(hostEnv.act({ action: 'install', tool: 'node', version: '26' }, verify),
    (error: unknown) => error instanceof HttpError && error.status === 409 && /需要更新主机镜像/.test(error.message));
});

// Level 4 images (base B, dev.31) carry build-essential: the sentences about a missing C compiler show only where the
// host has no /usr/bin/cc (an older image).
test('the missing-compiler notes show only on a host without a C compiler', async t => {
  const without = await fixture(t, { compiler: '/nonexistent/cc' });
  const notes = async (hostEnv: typeof without.hostEnv) => Object.fromEntries((await hostEnv.status()).tools.map(tool => [tool.id, tool.note]));
  assert.deepEqual(await notes(without.hostEnv), {
    node: undefined,
    python: '预编译版本（python-build-standalone）。主机镜像没有 C 编译器，需要编译的 pip 包装不上。',
    go: '主机镜像没有 C 编译器，cgo 不可用（Go 会自动关闭 cgo）。',
    java: '没有国内镜像，从 Adoptium（GitHub）下载。',
    rust: '用 rustup 的 minimal 配置安装（rustc、cargo、rust-std）。主机镜像没有链接器（cc），多数 crate 无法构建。',
  });
  const cc = join(without.root, 'bin', 'cc');
  await writeFile(cc, '#!/bin/sh\n');
  await chmod(cc, 0o755);
  const withCc = await fixture(t, { compiler: cc });
  assert.deepEqual(await notes(withCc.hostEnv), {
    node: undefined, python: '预编译版本（python-build-standalone）。', go: undefined, java: '没有国内镜像，从 Adoptium（GitHub）下载。',
    rust: '用 rustup 的 minimal 配置安装（rustc、cargo、rust-std）。',
  });
});

test('an outdated Mac app or image (stationIssue) installs nothing', async t => {
  const { hostEnv, calls } = await fixture(t, { stationIssue: '此主机的应用版本过旧。' });
  const status = await hostEnv.status();
  assert.equal(status.available, false);
  assert.equal(status.issue, '此主机的应用版本过旧。');
  await assert.rejects(hostEnv.act({ action: 'install', tool: 'go', version: '1.27' }, verify),
    (error: unknown) => error instanceof HttpError && error.status === 409);
  assert.ok((await calls()).every(call => call.args[0] !== 'use'));
});

test('installs Node through the China mirror with a sanitized environment, streaming its log', async t => {
  const { hostEnv, frames, calls, home } = await fixture(t);
  const before = await hostEnv.status();
  assert.equal(before.available, true);
  assert.equal(before.mise, '2026.12.0');
  assert.equal(before.mirror, 'china');
  assert.equal(before.config, '~/.config/mise/config.toml');
  assert.equal(before.shims, '~/.local/share/mise/shims');
  assert.deepEqual(tool(before, 'node').installed, []);

  const started = await hostEnv.act({ action: 'install', tool: 'node', version: '26' }, verify);
  assert.equal(started.job?.state, 'running');
  assert.equal(started.job?.tool, 'node');
  const done = await until(() => hostEnv.status(), settled, 'the install end');
  assert.equal(done.job?.state, 'done', JSON.stringify(done.job));
  assert.deepEqual(tool(done, 'node').installed, [{ version: '26.14.0', active: true, requested: '26.14.0' }]);
  assert.equal(tool(done, 'node').configured, '26.14.0');
  assert.match(readFileSync(join(home, '.config', 'mise', 'config.toml'), 'utf8'), /^node = "26\.14\.0"$/m);
  assert.ok(done.job?.log.includes('$ mise use --global --pin node@26'));
  assert.ok(done.job?.log.some(line => /mise ✓ node@26\.14\.0/.test(line)));

  const use = (await calls()).find(call => call.args[0] === 'use')!;
  assert.deepEqual(use.args, ['use', '--global', '--pin', 'node@26']);
  assert.equal(use.env.MISE_NODE_MIRROR_URL, mirrors.node);
  assert.equal(use.env.MISE_GO_DOWNLOAD_MIRROR, mirrors.go);
  assert.equal(use.env.RUSTUP_DIST_SERVER, mirrors.rustDist);
  assert.equal(use.env.RUSTUP_UPDATE_ROOT, mirrors.rustRoot);
  assert.equal(use.env.MISE_RUST_DEFAULT_HOST, 'x86_64-unknown-linux-gnu');
  assert.equal(use.env.PATH, '/usr/local/bin:/usr/bin:/bin');
  assert.equal(use.env.HOME, home);
  assert.equal(use.env.MISE_CONFIG_DIR, join(home, '.config', 'mise'));
  assert.equal(use.env.MISE_DATA_DIR, join(home, '.local', 'share', 'mise'));
  assert.equal(use.env.MISE_YES, '1');
  assert.equal(use.env.HTTPS_PROXY, 'http://proxy.example:3128');
  for (const secret of ['GITHUB_TOKEN', 'PF_STATION_PASSWORD', 'XDG_CONFIG_HOME']) assert.equal(use.env[secret], undefined, secret);

  // The frames carry the job and its lines in order, from where the previous frame stopped; the last one is the end.
  assert.equal(frames[0].type, 'host-env');
  assert.equal((frames[0].job as Data).state, 'running');
  let next = 0;
  const streamed: string[] = [];
  for (const frame of frames) {
    assert.equal(frame.from, next);
    streamed.push(...frame.lines as string[]);
    next += (frame.lines as string[]).length;
  }
  assert.deepEqual(streamed, done.job?.log);
  assert.equal((frames.at(-1)!.job as Data).state, 'done');
});

test('「官方源」 drops the mirror variables and is kept across restarts', async t => {
  const { hostEnv, make, calls, state } = await fixture(t);
  const changed = await hostEnv.act({ action: 'mirror', mirror: 'official' }, verify);
  assert.equal(changed.mirror, 'official');
  assert.deepEqual(JSON.parse(readFileSync(join(state, 'host-env.json'), 'utf8')), { mirror: 'official' });
  const again = make();
  t.after(() => again.close());
  assert.equal((await again.status()).mirror, 'official');
  await hostEnv.act({ action: 'install', tool: 'go', version: '1.27' }, verify);
  assert.equal((await until(() => hostEnv.status(), settled)).job?.state, 'done');
  const use = (await calls()).find(call => call.args[0] === 'use')!;
  for (const name of ['MISE_NODE_MIRROR_URL', 'MISE_GO_DOWNLOAD_MIRROR', 'RUSTUP_DIST_SERVER']) assert.equal(use.env[name], undefined, name);
  assert.equal(use.env.RUSTUP_UPDATE_ROOT, 'https://static.rust-lang.org/rustup');
  await assert.rejects(hostEnv.act({ action: 'mirror', mirror: 'tuna' }, verify), (error: unknown) => error instanceof HttpError && error.status === 400);
});

test('one operation at a time; cancel stops mise and its children', async t => {
  const { hostEnv, ctl, home } = await fixture(t);
  await ctl('hold');
  await hostEnv.act({ action: 'install', tool: 'java', version: 'temurin-25' }, verify);
  await until(() => hostEnv.status(), status => (status.job?.log ?? []).some(line => /downloading\s+2 MB/.test(line)), 'progress lines');
  assert.equal(hostEnv.busy, true);
  await assert.rejects(hostEnv.act({ action: 'install', tool: 'node', version: '24' }, verify),
    (error: unknown) => error instanceof HttpError && error.status === 409 && /正在安装 Java 25/.test(error.message));
  const child = Number(readFileSync(join(home, '.fake-mise', 'child.pid'), 'utf8'));
  const cancelled = await hostEnv.act({ action: 'cancel' }, verify);
  assert.equal(cancelled.job?.state, 'cancelled');
  assert.equal(cancelled.job?.error, '已取消。');
  assert.equal(hostEnv.busy, false);
  // The held install's `sleep` was in mise's process group.
  for (let attempt = 0; attempt < 100 && alive(child); attempt++) await delay(20);
  assert.equal(alive(child), false);
  assert.deepEqual(tool(await hostEnv.status(), 'java').installed, []);
  await assert.rejects(hostEnv.act({ action: 'cancel' }, verify), (error: unknown) => error instanceof HttpError && error.status === 409);
});

test('cancel reaches what mise left in its group after mise itself exited: SIGKILL for a child ignoring SIGTERM', async t => {
  const { hostEnv, ctl, home } = await fixture(t);
  const pidOf = (name: string) => Number(readFileSync(join(home, '.fake-mise', name), 'utf8'));
  await ctl('linger');
  await hostEnv.act({ action: 'install', tool: 'go', version: '1.27' }, verify);
  try {
    for (let attempt = 0; attempt < 250 && !existsSync(join(home, '.fake-mise', 'mise.pid')); attempt++) await delay(20);
    // mise has exited (and been reaped); the job still waits for the output its leftover child holds open.
    for (let attempt = 0; attempt < 250 && existsSync(`/proc/${pidOf('mise.pid')}`); attempt++) await delay(20);
    assert.equal(existsSync(`/proc/${pidOf('mise.pid')}`), false);
    assert.equal((await hostEnv.status()).job?.state, 'running');
    const lingering = pidOf('linger.pid');
    assert.equal(alive(lingering), true);
    const from = performance.now();
    // SIGKILL comes three seconds after SIGTERM: well short of the child's 300 s even on a loaded machine.
    let timer: NodeJS.Timeout | undefined;
    const cancelled = await Promise.race([hostEnv.act({ action: 'cancel' }, verify),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('cancel not done within 12 s')), 12_000); })])
      .finally(() => clearTimeout(timer));
    assert.ok(performance.now() - from < 12_000);
    assert.equal(cancelled.job?.state, 'cancelled');
    assert.equal(cancelled.job?.error, '已取消。');
    for (let attempt = 0; attempt < 50 && alive(lingering); attempt++) await delay(20);
    assert.equal(alive(lingering), false);
  } finally {
    // Here, not in t.after: the fixture's close runs first there and waits for the job, so for this child.
    try { process.kill(pidOf('linger.pid'), 'SIGKILL'); } catch { /* gone or never started */ }
  }
});

function alive(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch { return false; }
}

test('a failed install says why in one line, with the command and the end of mise output as its detail', async t => {
  const { hostEnv, ctl } = await fixture(t);
  await ctl('fail-go', 'HTTP status client error (404 Not Found) for url (https://mirror.example/go1.27.4.linux-amd64.tar.gz.sha256)');
  await hostEnv.act({ action: 'install', tool: 'go', version: '1.27' }, verify);
  const status = await until(() => hostEnv.status(), settled);
  assert.equal(status.job?.state, 'failed');
  assert.equal(status.job?.error,
    '安装 Go 1.27 失败（mise 退出码 1）：HTTP status client error (404 Not Found) for url (https://mirror.example/go1.27.4.linux-amd64.tar.gz.sha256)。');
  assert.match(status.job?.detail ?? '', /^命令：mise use --global --pin go@1\.27\n镜像：国内镜像\n--- 输出末尾 ---\n/);
  assert.match(status.job?.detail ?? '', /404 Not Found/);
  assert.deepEqual(tool(status, 'go').installed, []);
});

test('a toolchain that needs a library the image lacks says which one (Node 26: libatomic)', async t => {
  const { hostEnv, ctl } = await fixture(t);
  await ctl('fail-node', '~/.local/share/mise/installs/node/26.14.0/bin/node: error while loading shared libraries: libatomic.so.1: ' +
    'cannot open shared object file: No such file or directory');
  await hostEnv.act({ action: 'install', tool: 'node', version: '26' }, verify);
  const status = await until(() => hostEnv.status(), settled);
  assert.equal(status.job?.state, 'failed');
  assert.equal(status.job?.error, '安装 Node.js 26 失败：主机镜像缺少 libatomic.so.1（Node 26 起需要），请更新主机镜像，或换一个版本。');
  assert.match(status.job?.detail ?? '', /libatomic\.so\.1: cannot open shared object file/);
});

test('mise that stops printing is stopped after the stall limit', async t => {
  const { hostEnv, ctl } = await fixture(t, { timeouts: { stallMs: 1000 } });
  await ctl('hold');
  await ctl('silent');
  await hostEnv.act({ action: 'install', tool: 'rust', version: 'stable' }, verify);
  const status = await until(() => hostEnv.status(), settled);
  assert.equal(status.job?.state, 'failed');
  assert.equal(status.job?.error, '安装 Rust stable 超过 1 秒没有任何输出，已中止。');
});

test('Rust installs with the minimal rustup profile; default and remove act on installed versions', async t => {
  const { hostEnv, calls, home } = await fixture(t);
  await hostEnv.act({ action: 'install', tool: 'rust', version: 'stable' }, verify);
  await until(() => hostEnv.status(), settled);
  assert.ok((await calls()).some(call => call.args.join(' ') === 'use --global --pin rust[profile=minimal]@stable'));

  await hostEnv.act({ action: 'install', tool: 'node', version: '24' }, verify);
  await until(() => hostEnv.status(), status => settled(status) && status.job?.version === '24');
  await hostEnv.act({ action: 'install', tool: 'node', version: '26' }, verify);
  let status = await until(() => hostEnv.status(), status => settled(status) && status.job?.version === '26');
  assert.deepEqual(tool(status, 'node').installed, [{ version: '24.15.1', active: false }, { version: '26.14.0', active: true, requested: '26.14.0' }]);

  // 设为默认: an installed version, no download.
  await hostEnv.act({ action: 'default', tool: 'node', version: '24.15.1' }, verify);
  status = await until(() => hostEnv.status(), status => settled(status) && status.job?.action === 'default');
  assert.equal(status.job?.state, 'done');
  assert.equal(tool(status, 'node').configured, '24.15.1');
  assert.ok((await calls()).some(call => call.args.join(' ') === 'use --global node@24.15.1'));

  // Removing the default one takes it out of the global config (unuse); another one is just uninstalled.
  await hostEnv.act({ action: 'remove', tool: 'node', version: '24.15.1' }, verify);
  status = await until(() => hostEnv.status(), status => settled(status) && status.job?.action === 'remove');
  assert.equal(status.job?.state, 'done', JSON.stringify(status.job));
  assert.ok((await calls()).some(call => call.args.join(' ') === 'unuse --global node@24.15.1'));
  assert.equal(tool(status, 'node').configured, undefined);
  assert.doesNotMatch(readFileSync(join(home, '.config', 'mise', 'config.toml'), 'utf8'), /^node =/m);
  await hostEnv.act({ action: 'remove', tool: 'node', version: '26.14.0' }, verify);
  status = await until(() => hostEnv.status(), status => settled(status) && status.job?.version === '26.14.0');
  assert.ok((await calls()).some(call => call.args.join(' ') === 'uninstall node@26.14.0'));
  assert.deepEqual(tool(status, 'node').installed, []);

  await assert.rejects(hostEnv.act({ action: 'remove', tool: 'node', version: '22.0.0' }, verify),
    (error: unknown) => error instanceof HttpError && error.status === 409 && /没有安装/.test(error.message));
});

test('requests name an offered tool and a plain version', async t => {
  const { hostEnv } = await fixture(t);
  for (const input of [{ action: 'install', tool: 'ruby', version: '3' }, { action: 'install', tool: 'node', version: 'ref:main' },
    { action: 'install', tool: 'node', version: 'path:/tmp/x' }, { action: 'install', tool: 'node', version: '../../x' },
    { action: 'install', tool: 'node', version: 'system' }, { action: 'install', tool: 'node', version: '26 --global' },
    { action: 'install', tool: 'node', version: '26', extra: 1 }, { action: 'install', tool: 'node' }, { action: 'explode' }]) {
    await assert.rejects(hostEnv.act(input, verify), (error: unknown) => error instanceof HttpError && error.status === 400, JSON.stringify(input));
  }
  // A custom version the table does not list is fine (through mise itself with 官方源).
  await hostEnv.act({ action: 'mirror', mirror: 'official' }, verify);
  await hostEnv.act({ action: 'install', tool: 'python', version: '3.11.9' }, verify);
  const status = await until(() => hostEnv.status(), settled);
  assert.equal(status.job?.state, 'done');
  assert.deepEqual(tool(status, 'python').installed, [{ version: '3.11.9', active: true, requested: '3.11.9' }]);
});

/** A python-build-standalone mirror like npmmirror's: JSON listings, `<tag>/<file>`, SHA256SUMS. */
async function pythonMirror(t: TestContext, root: string, { corrupt = false } = {}) {
  const build = join(root, 'pbs');
  await mkdir(join(build, 'python', 'bin'), { recursive: true });
  await writeFile(join(build, 'python', 'bin', 'python3'), '#!/bin/sh\necho "Python 3.15.2"\n', { mode: 0o755 });
  const file = 'cpython-3.15.2+20261124-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz';
  execFileSync('tar', ['-czf', join(root, file), '-C', build, 'python']);
  const tarball = readFileSync(join(root, file));
  const digest = createHash('sha256').update(corrupt ? Buffer.from('other') : tarball).digest('hex');
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? '');
    const send = (body: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/pbs/') return send([{ name: '20261020/', type: 'dir' }, { name: '20261124/', type: 'dir' }, { name: '20261201/', type: 'dir' }]);
    // The newest release is still syncing: no SHA256SUMS yet.
    if (req.url === '/pbs/20261201/') return send([{ name: file.replaceAll('20261124', '20261201'), type: 'file' }]);
    if (req.url === '/pbs/20261124/') {
      return send([{ name: file, type: 'file' }, { name: file.replace('3.15.2', '3.14.10'), type: 'file' }, { name: 'SHA256SUMS', type: 'file' },
        { name: file.replace('x86_64', 'aarch64'), type: 'file' }, { name: file.replace('3.15.2', '3.15.1'), type: 'file' }]);
    }
    if (req.url === '/pbs/20261124/SHA256SUMS') { res.end(`${'0'.repeat(64)}  other.tar.gz\n${digest}  ${file}\n`); return; }
    if (req.url === `/pbs/20261124/${encodeURIComponent(file).replaceAll('%2B', '+')}` || req.url === `/pbs/20261124/${file}`) {
      res.writeHead(200, { 'content-length': tarball.length });
      res.end(tarball);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(done => server.close(() => done())));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/pbs/`, requests };
}

test('国内镜像 Python: the mirror tarball is checked against SHA256SUMS, unpacked where mise adopts it, then used', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-env-pbs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mirror = await pythonMirror(t, root);
  const { hostEnv, calls, home } = await fixture(t, { pythonMirror: mirror.base });
  await hostEnv.act({ action: 'install', tool: 'python', version: '3.15' }, verify);
  const status = await until(() => hostEnv.status(), settled);
  assert.equal(status.job?.state, 'done', JSON.stringify(status.job));
  const data = join(home, '.local', 'share', 'mise');
  assert.equal(execFileSync(join(data, 'installs', 'python', '3.15.2', 'bin', 'python3'), { encoding: 'utf8' }).trim(), 'Python 3.15.2');
  assert.ok((await calls()).some(call => call.args.join(' ') === 'use --global python@3.15.2'));
  assert.ok(!(await calls()).some(call => call.args.includes('--pin') && call.args.at(-1)?.startsWith('python')));
  assert.deepEqual(tool(status, 'python').installed, [{ version: '3.15.2', active: true, requested: '3.15.2' }]);
  assert.ok(status.job?.log.some(line => /^sha256 一致：[0-9a-f]{64}$/.test(line)));
  assert.ok(status.job?.log.some(line => line === 'Python 3.15.2'));
  assert.deepEqual(readdirSync(data).filter(name => name.startsWith('.pf-env-')), []);
  assert.ok(!mirror.requests.some(url => url.includes('/20261201/cpython')));
});

test('国内镜像 Python refuses a tarball that differs from SHA256SUMS and leaves nothing behind', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-env-pbs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mirror = await pythonMirror(t, root, { corrupt: true });
  const { hostEnv, home } = await fixture(t, { pythonMirror: mirror.base });
  await hostEnv.act({ action: 'install', tool: 'python', version: '3.15' }, verify);
  const status = await until(() => hostEnv.status(), settled);
  assert.equal(status.job?.state, 'failed');
  assert.equal(status.job?.error, 'Python 3.15.2 的压缩包与 SHA256SUMS 不一致，已拒绝安装。');
  assert.match(status.job?.detail ?? '', /期望：[0-9a-f]{64}\n实际：[0-9a-f]{64}/);
  const data = join(home, '.local', 'share', 'mise');
  assert.equal(existsSync(join(data, 'installs', 'python', '3.15.2')), false);
  assert.deepEqual(readdirSync(data).filter(name => name.startsWith('.pf-env-')), []);

  // A version the mirror does not carry says so.
  await hostEnv.act({ action: 'install', tool: 'python', version: '3.9' }, verify);
  const missing = await until(() => hostEnv.status(), status => settled(status) && status.job?.version === '3.9');
  assert.match(missing.job?.error ?? '', /^Python 镜像最近的 3 个发布里没有 Python 3\.9（x86_64-unknown-linux-gnu）/);
});

test('GET and POST /api/host/env through the route', async t => {
  const { hostEnv } = await fixture(t);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    void hostEnv.handle(req, res, url, { token: 't', verify, origin: new URL('http://127.0.0.1') }).then(handled => {
      if (!handled) { res.writeHead(404); res.end(); }
    }, (error: unknown) => {
      res.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(done => server.close(() => done())));
  const port = (server.address() as AddressInfo).port;
  const call = (method: string, path: string, body?: unknown) => new Promise<{ status: number; body: Data }>((done, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { 'content-type': 'application/json' } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => done({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const read = await call('GET', '/api/host/env');
  assert.equal(read.status, 200);
  assert.equal(read.body.available, true);
  assert.equal((await call('GET', '/api/host/env?x=1')).status, 400);
  assert.equal((await call('PUT', '/api/host/env')).status, 405);
  const posted = await call('POST', '/api/host/env', { action: 'install', tool: 'node', version: '22' });
  assert.equal(posted.status, 200);
  assert.equal((posted.body.job as Data).state, 'running');
  await until(() => hostEnv.status(), settled);
  assert.equal((await call('GET', '/api/other')).status, 404);
});

test('the station serves /api/host/env to a signed-in page only (registration in station.ts)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-env-station-'));
  // The route reads mise's directories from the station's environment: an image sets MISE_CONFIG_DIR (and its
  // siblings), so they go with HOME for the paths below to be the private home's defaults.
  const mise = ['MISE_CONFIG_DIR', 'MISE_DATA_DIR', 'MISE_CACHE_DIR', 'MISE_STATE_DIR'];
  const previous = new Map(['HOME', ...mise].map(key => [key, process.env[key]]));
  process.env.HOME = join(root, 'home');
  for (const key of mise) delete process.env[key];
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'home'));
  await mkdir(join(root, 'workspace'));
  const origin = 'https://station.test';
  const password = 'fixture password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_WORKSPACE: join(root, 'workspace'),
    PF_STATION_STATE: join(root, 'state') });
  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('Unexpected agent launch'); } };
  const station = createStation(config, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  const port = (station.server.address() as AddressInfo).port;
  const api = (path: string, cookie = '', data?: object) => new Promise<{ code: number; body: Data; cookie: string }>((done, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', headers: {
      host: config.origin.host, origin, cookie, ...(data && { 'content-type': 'application/json' }),
    } }, res => {
      let raw = '';
      res.setEncoding('utf8').on('data', chunk => { raw += chunk; });
      res.on('end', () => done({ code: res.statusCode!, body: JSON.parse(raw), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] ?? '' }));
    });
    req.on('error', reject).end(data ? JSON.stringify(data) : undefined);
  });
  assert.equal((await api('/api/host/env')).code, 401);
  const refused = await api('/api/host/env', '', { action: 'install', tool: 'node', version: '26' });
  assert.equal(refused.code, 401);
  assert.equal(refused.body.outcome, 'refused');
  const { cookie } = await api('/api/web-auth', '', { password });
  const read = await api('/api/host/env', cookie);
  assert.equal(read.code, 200);
  assert.equal(read.body.config, '~/.config/mise/config.toml');
  assert.equal((await api('/api/host/env', cookie, { action: 'nope' })).code, 400);
  assert.equal((await api('/api/host/env', cookie, { action: 'cancel' })).code, 409);
  // This development host has no /usr/local/bin/mise: the route is read-only, as on an image before base image B.
  if (!existsSync('/usr/local/bin/mise')) {
    assert.equal(read.body.available, false);
    assert.match(String(read.body.issue), /^需要更新主机镜像/);
    assert.equal((await api('/api/host/env', cookie, { action: 'install', tool: 'node', version: '26' })).code, 409);
  }
});

const realMise = '/usr/local/bin/mise';
test('重建环境 with the real mise: listing a .mise.toml runs none of its templates and leaves no trust behind', {
  timeout: 60_000, skip: existsSync(realMise) ? false : `no ${realMise} on this host` }, async t => {
  const { hostEnv, root, home } = await fixture(t, { mise: realMise });
  const repo = join(root, 'repo');
  await mkdir(repo);
  const marker = join(root, 'template-ran');
  await writeFile(join(repo, '.mise.toml'),
    `[env]\nPF_PROBE = "{{ exec(command='touch ${marker}') }}"\n[tools]\nnode = "{{ exec(command='touch ${marker}') }}24.22.2"\n`);
  const refused = await hostEnv.declared(repo);
  assert.ok('error' in refused, JSON.stringify(refused));
  assert.match(refused.error, /要信任才能读的内容/);
  assert.equal(existsSync(marker), false, 'a template ran while the list was read');
  const records = join(home, '.local', 'state', 'mise', 'trusted-configs');
  assert.deepEqual(existsSync(records) ? readdirSync(records) : [], []);
  // A file of plain versions reads untrusted.
  await writeFile(join(repo, '.mise.toml'), '[tools]\nnode = "24.22.2"\n');
  assert.deepEqual(await hostEnv.declared(repo), { tools: [{ tool: 'node', requested: '24.22.2', version: '24.22.2', installed: false }] });
  assert.equal(existsSync(marker), false);
});

test('重建环境: a repository .mise.toml is read in its directory, untrusted, so one needing trust is refused; installOnly installs without the global config', async t => {
  const { hostEnv, calls, home, root } = await fixture(t);
  const repo = join(root, 'repo');
  await mkdir(repo);
  // No .mise.toml: nothing declared.
  assert.deepEqual(await hostEnv.declared(repo), { tools: [] });
  await writeFile(join(repo, '.mise.toml'), '[tools]\nnode = "24"\ngo = ["1.26", "1.27.4"]\n');
  await hostEnv.act({ action: 'install', tool: 'node', version: '22' }, verify);
  await until(() => hostEnv.status(), settled);
  // Only the repository's entries count: the global node 22 is not one of them.
  const before = await hostEnv.declared(repo);
  assert.deepEqual(before, { tools: [
    { tool: 'node', requested: '24', version: '24.15.1', installed: false },
    { tool: 'go', requested: '1.26', version: '1.26.9', installed: false },
    { tool: 'go', requested: '1.27.4', version: '1.27.4', installed: false },
  ] });
  // A workspace reached through a symbolic link: mise names the file by its real path, the same entries count.
  await symlink(repo, join(root, 'linked'));
  assert.deepEqual(await hostEnv.declared(join(root, 'linked')), before);
  const read = (await calls()).find(call => call.args.join(' ') === 'ls --current --json')!;
  // Untrusted: no trusted path, no MISE_YES=1 to answer mise's trust question, a state directory of its own (so no
  // earlier `mise trust` of the owner's counts either).
  assert.equal(read.env.MISE_TRUSTED_CONFIG_PATHS, undefined);
  assert.notEqual(read.env.MISE_YES, '1');
  assert.ok(read.env.MISE_STATE_DIR && read.env.MISE_STATE_DIR !== join(home, '.local', 'state', 'mise'), read.env.MISE_STATE_DIR);
  assert.equal(read.env.GITHUB_TOKEN, undefined);
  const job = await hostEnv.installOnly('go', '1.27.4');
  assert.equal(job.state, 'done', JSON.stringify(job));
  assert.ok((await calls()).some(call => call.args.join(' ') === 'install go@1.27.4'));
  assert.ok(!(await calls()).some(call => call.args[0] === 'use' && call.args.at(-1)?.startsWith('go')));
  assert.equal(readFileSync(join(home, '.config', 'mise', 'config.toml'), 'utf8'), '[tools]\nnode = "22.22.3"\n');
  assert.deepEqual((await hostEnv.declared(repo) as { tools: { installed: boolean }[] }).tools.map(row => row.installed), [false, false, true]);
  // A failure resolves with its sentence; a running operation refuses the next one as the page's does.
  await writeFile(join(home, '.fake-mise', 'fail-node'), 'download failed: 404');
  const failed = await hostEnv.installOnly('node', '24');
  assert.equal(failed.state, 'failed');
  assert.match(failed.error ?? '', /安装 Node\.js 24 失败（mise 退出码 1）：download failed: 404/);
  await writeFile(join(home, '.fake-mise', 'hold'), '');
  const held = hostEnv.installOnly('go', '1.26');
  await until(() => hostEnv.status(), status => status.job?.state === 'running');
  await assert.rejects(hostEnv.installOnly('node', '26'), (error: unknown) => error instanceof HttpError && error.status === 409);
  await writeFile(join(home, '.fake-mise', 'release'), '');
  assert.equal((await held).state, 'done');
  // A file that needs trust to be read (a template could run a command) is refused, never trusted for the read: the
  // template does not run and mise records no trust — not even for a file the owner trusted before.
  await writeFile(join(repo, '.mise.toml'), '[tools]\nnode = "{{ exec(command=\'id\') }}24"\n');
  const records = join(home, '.local', 'state', 'mise', 'trusted-configs');
  for (const before of ['', `${join(repo, '.mise.toml')}\n`]) {
    if (before) {
      await mkdir(join(records, '..'), { recursive: true });
      await writeFile(records, before);
    }
    const template = await hostEnv.declared(repo);
    assert.ok('error' in template, JSON.stringify(template));
    assert.equal(template.error, '.mise.toml 里有要信任才能读的内容（模板、[env] 或钩子），列清单时不读它：只写 [tools] 的版本号，或者在终端里自己 mise install。');
    assert.equal(existsSync(join(home, '.fake-mise', 'template-ran')), false);
    assert.equal(await readFile(records, 'utf8').catch(() => ''), before);
  }
  await rm(records);
  // A file mise cannot read is an error naming the command, not an empty list.
  await writeFile(join(repo, '.mise.toml'), 'node = x\n');
  const broken = await hostEnv.declared(repo);
  assert.ok('error' in broken, JSON.stringify(broken));
  assert.match(broken.error, /^无法读取 \.mise\.toml 声明的版本（mise ls 退出码 1/);
});
