// carries: packages/host/src/agy-install.ts
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { StepFailure } from '@polyforge/kernel';
import { createAgyInstaller, minimumAgyVersion, type AgyManifest } from '../index.ts';

const run = promisify(execFile);
let serial = 0;

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-agy-install-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await Promise.all([mkdir(home), mkdir(workspace)]);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, home, workspace };
}

async function packageBytes(root: string, version: string, options: { binary?: string; output?: string; exit?: number } = {}) {
  const dir = join(root, `pkg-${++serial}`);
  const binary = options.binary ?? 'agy';
  const file = join(dir, binary);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `#!/bin/sh\nprintf "${options.output ?? version}\\n"\n${options.exit !== undefined ? `exit ${options.exit}\n` : ''}`, { mode: 0o755 });
  const archive = join(root, `pkg-${serial}.tar.gz`);
  await run('tar', ['-czf', archive, '-C', dir, binary]);
  return readFile(archive);
}

const digest = (bytes: Buffer) => createHash('sha512').update(bytes).digest('hex');
function manifestFor(version: string, bytes: Buffer, options: { key?: string; binary?: string; sha512?: string; path?: string } = {}): AgyManifest {
  const key = options.key ?? 'linux-x64';
  return {
    version,
    packages: { [key]: { url: `https://downloads.example.test${options.path ?? `/agy-${version}.tgz`}`,
      sha512: options.sha512 ?? digest(bytes), ...(options.binary ? { binary: options.binary } : {}) } },
  };
}

function fakeFetch(bytes: Buffer, { chunk = bytes.length, hang = false, seen = [] as string[], status = 200 } = {}) {
  const parts: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += Math.max(1, chunk)) parts.push(bytes.subarray(at, at + Math.max(1, chunk)));
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    seen.push(String(input));
    let at = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true }); },
      async pull(controller) {
        if (at < parts.length) return controller.enqueue(parts[at++]);
        if (hang) return new Promise(() => {});
        controller.close();
      },
    });
    return new Response(body, { status, headers: { 'content-length': String(bytes.length) } });
  }) as typeof fetch;
  return { request, seen };
}

const failures = async (promise: Promise<unknown>): Promise<StepFailure> => {
  try { await promise; } catch (error) {
    assert.ok(error instanceof StepFailure, String(error));
    return error;
  }
  assert.fail('expected a StepFailure');
};

test('selects the controlled manifest package by platform and arch and refuses unsupported targets and low versions', async t => {
  const { root, home, workspace } = await scratch(t);
  const bytes = await packageBytes(root, '1.5.31');
  const manifest: AgyManifest = {
    version: '1.5.31',
    packages: {
      'linux-x64': { url: 'https://downloads.example.test/x64.tgz', sha512: digest(bytes) },
      'linux-arm64': { url: 'https://downloads.example.test/arm64.tgz', sha512: digest(bytes) },
    },
  };
  const seen: string[] = [];
  const make = (overrides: Partial<Parameters<typeof createAgyInstaller>[0]> = {}) =>
    createAgyInstaller({ workspace, home, manifest, request: fakeFetch(bytes, { seen }).request, ...overrides });
  const result = await make().install({ home, workspace, signal: new AbortController().signal });
  assert.deepEqual(result, { version: '1.5.31', changed: true });
  assert.deepEqual(seen, ['https://downloads.example.test/x64.tgz']);
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.5.31');

  for (const [platform, arch] of [['win32', 'x64'], ['linux', 'ia32']] as const) {
    const error = await failures(make({ platform, arch }).install({ home: join(root, 'unused'), workspace,
      signal: new AbortController().signal }));
    assert.match(error.message, /^此主机平台（.*）没有可安装的 Antigravity。$/);
  }
  const low = await packageBytes(root, '1.5.30');
  const lowManifest = manifestFor('1.5.30', low);
  const lowError = await failures(createAgyInstaller({ workspace, home: join(root, 'low'), manifest: lowManifest,
    request: fakeFetch(low).request }).install({ home: join(root, 'low'), workspace, signal: new AbortController().signal }));
  assert.equal(lowError.message, `Antigravity 的软件包版本 1.5.30 低于最低支持版本 ${minimumAgyVersion}，已拒绝安装。`);
  const missingError = await failures(make({ manifest: manifestFor('1.5.31', bytes, { key: 'linux-arm64' }) })
    .install({ home: join(root, 'missing'), workspace, signal: new AbortController().signal }));
  assert.equal(missingError.message, 'Antigravity 的软件包清单里没有 linux-x64 的安装包。');
  const arm64 = createAgyInstaller({ workspace, home: join(root, 'arm64'), platform: 'linux', arch: 'arm64', manifest,
    request: fakeFetch(bytes, { seen }).request });
  assert.equal((await arm64.install({ home: join(root, 'arm64'), workspace, signal: new AbortController().signal })).version, '1.5.31');
  assert.deepEqual(seen.slice(-1), ['https://downloads.example.test/arm64.tgz']);
});

test('uses the call-time workspace scope for conflicts and keeps the previous install on refusal', async t => {
  const { root, home, workspace: safe } = await scratch(t);
  const first = await packageBytes(root, '1.5.31');
  const second = await packageBytes(root, '1.6.0');
  let payload = first;
  let manifest = manifestFor('1.5.31', first);
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await fakeFetch(payload).request(input, init);
    return response;
  }) as typeof fetch;
  const installer = createAgyInstaller({ workspace: root, home, manifest: () => manifest, request });
  const allowed = await installer.install({ home, workspace: safe, signal: new AbortController().signal });
  assert.deepEqual(allowed, { version: '1.5.31', changed: true });
  const current = join(home, '.local/share/pf-antigravity/current');
  const oldCurrent = await readlink(current);
  manifest = manifestFor('1.6.0', second);
  payload = second;
  const conflict = await failures(installer.install({ home, workspace: safe,
    registeredWorkspaces: () => [root], signal: new AbortController().signal }));
  assert.match(conflict.message, /Antigravity 的安装目录 ~\/\.local 必须在工作空间/);
  assert.equal(await readlink(current), oldCurrent);
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.5.31');
  const updated = await installer.install({ home, workspace: safe, registeredWorkspaces: () => [safe],
    signal: new AbortController().signal });
  assert.deepEqual(updated, { version: '1.6.0', changed: true });
  assert.equal((await readdir(join(home, '.local'))).filter(name => name.startsWith('.pf-agy-')).length, 0);
});

test('refuses a matching version probe that exits non-zero and keeps the previous install usable', async t => {
  const { root, home, workspace } = await scratch(t);
  const first = await packageBytes(root, '1.5.31');
  const bad = await packageBytes(root, '1.6.0', { exit: 1 });
  let payload = first;
  let manifest = manifestFor('1.5.31', first);
  const request = (async (input: string | URL | Request, init?: RequestInit) => fakeFetch(payload).request(input, init)) as typeof fetch;
  const installer = createAgyInstaller({ workspace, home, manifest: () => manifest, request });
  assert.deepEqual(await installer.install({ home, workspace, signal: new AbortController().signal }),
    { version: '1.5.31', changed: true });
  const current = join(home, '.local/share/pf-antigravity/current');
  const versions = join(home, '.local/share/pf-antigravity/versions');
  const oldCurrent = await readlink(current);
  const countBefore = (await readdir(versions)).length;
  manifest = manifestFor('1.6.0', bad);
  payload = bad;
  const error = await failures(installer.install({ home, workspace, currentVersion: '1.5.31',
    signal: new AbortController().signal }));
  assert.match(error.message, /检查 Antigravity 版本失败（退出码 1）/);
  assert.equal(await readlink(current), oldCurrent);
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.5.31');
  assert.equal((await readdir(versions)).length, countBefore);
  assert.equal((await readdir(join(home, '.local'))).filter(name => name.startsWith('.pf-agy-')).length, 0);
});

test('installs the official flat manifest with the antigravity root binary', async t => {
  const { root, home, workspace } = await scratch(t);
  const bytes = await packageBytes(root, '1.6.1', { binary: 'antigravity' });
  const manifest: AgyManifest = {
    version: '1.6.1',
    url: 'https://downloads.example.test/cli_linux_x64.tar.gz',
    sha512: digest(bytes),
  };
  const installer = createAgyInstaller({ workspace, home, manifest, request: fakeFetch(bytes).request });
  assert.deepEqual(await installer.install({ home, workspace, signal: new AbortController().signal }),
    { version: '1.6.1', changed: true });
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.6.1');
  const current = await readlink(join(home, '.local/share/pf-antigravity/current'));
  assert.match(current, /^versions\/1\.6\.1-/);
});
