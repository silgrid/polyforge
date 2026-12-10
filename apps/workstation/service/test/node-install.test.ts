// carries: apps/workstation/service/node-install.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createNodeInstall, newestLts, nodeRefusal, probeNode } from '../node-install.ts';
import { ltsVersion, mirrorDist, nodeDist, officialDist } from './fixtures/node-dist.ts';

const dist = { official: officialDist, mirror: mirrorDist };

async function scratch(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'station-node-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function installed(install: ReturnType<typeof createNodeInstall>) {
  install.start();
  await install.done;
  return install.view()!;
}

test('newestLts takes the first LTS with a Linux build for the architecture', () => {
  const files = ['linux-x64', 'linux-arm64'];
  assert.equal(newestLts([{ version: 'v25.0.0', lts: false, files }, { version: 'v24.3.0', lts: 'Krypton', files }, { version: 'v22.9.0', lts: 'Jod', files }], 'x64'), 'v24.3.0');
  assert.equal(newestLts([{ version: 'v24.3.0', lts: 'Krypton', files: ['linux-x64'] }, { version: 'v22.9.0', lts: 'Jod', files }], 'arm64'), 'v22.9.0');
  assert.equal(newestLts({ not: 'a list' }, 'x64'), undefined);
});

test('「安装 Node.js」 puts the newest LTS into ~/.local (node, npm, npx, npm\'s tree, the headers) and nothing else', async t => {
  const root = await scratch(t);
  const home = join(root, 'home');
  const seen: string[] = [];
  const install = createNodeInstall({ home, request: await nodeDist({ seen }), dist, env: { PATH: '' } });
  t.after(() => install.close());
  const job = await installed(install);
  assert.equal(job.state, 'done', job.error);
  assert.equal(job.version, ltsVersion);
  const local = join(home, '.local');
  assert.deepEqual((await readdir(local)).sort(), ['bin', 'include', 'lib']);
  assert.deepEqual((await readdir(join(local, 'bin'))).sort(), ['node', 'npm', 'npx']);
  assert.equal(await readlink(join(local, 'bin/npm')), '../lib/node_modules/npm/bin/npm-cli.js');
  assert.ok((await lstat(join(local, 'include/node/node.h'))).isFile());
  assert.equal(execFileSync(join(local, 'bin/node'), ['--version'], { encoding: 'utf8' }).trim(), ltsVersion);
  // index.json and the sums from nodejs.org, the tarball from the official origin by default; nothing else.
  assert.deepEqual(seen, [`${officialDist}/index.json`, `${officialDist}/${ltsVersion}/SHASUMS256.txt`,
    `${officialDist}/${ltsVersion}/node-${ltsVersion}-linux-${process.arch}.tar.gz`]);
  // PATH's node and npm now are these, and nothing on the way wrote an npmrc.
  const found = await probeNode({ PATH: join(local, 'bin') });
  assert.deepEqual(found, { node: join(local, 'bin/node'), npm: join(local, 'bin/npm'), version: ltsVersion.slice(1) });
  await assert.rejects(lstat(join(home, '.npmrc')), { code: 'ENOENT' });
});

test('a tarball whose sha256 is not nodejs.org\'s is refused and nothing is placed; 下载源 国内镜像 takes the tarball from the mirror', async t => {
  const root = await scratch(t);
  const home = join(root, 'home');
  const refused = createNodeInstall({ home, request: await nodeDist({ sum: 'f'.repeat(64) }), dist, env: { PATH: '' } });
  t.after(() => refused.close());
  const job = await installed(refused);
  assert.equal(job.state, 'failed');
  assert.match(job.error ?? '', /与 nodejs\.org 的校验和不一致，已拒绝安装/);
  assert.deepEqual(await readdir(join(home, '.local')), []);

  const state = join(root, 'state');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'host-env.json'), `${JSON.stringify({ mirror: 'china' })}\n`);
  const seen: string[] = [];
  const mirrored = createNodeInstall({ home, state, request: await nodeDist({ seen }), dist, env: { PATH: '' } });
  t.after(() => mirrored.close());
  assert.equal((await installed(mirrored)).state, 'done');
  assert.deepEqual(seen.slice(1), [`${officialDist}/${ltsVersion}/SHASUMS256.txt`, `${mirrorDist}/${ltsVersion}/node-${ltsVersion}-linux-${process.arch}.tar.gz`]);
});

test('a second install replaces the first in place: an older node and npm tree move aside, an owner\'s link is replaced', async t => {
  const root = await scratch(t);
  const home = join(root, 'home');
  const local = join(home, '.local');
  await mkdir(join(local, 'lib/node_modules/npm'), { recursive: true });
  await writeFile(join(local, 'lib/node_modules/npm/old'), 'old npm');
  await mkdir(join(local, 'bin'), { recursive: true });
  await symlink('/nonexistent/node-18/bin/node', join(local, 'bin/node'));
  const install = createNodeInstall({ home, request: await nodeDist(), dist, env: { PATH: '' } });
  t.after(() => install.close());
  assert.equal((await installed(install)).state, 'done');
  await assert.rejects(lstat(join(local, 'lib/node_modules/npm/old')), { code: 'ENOENT' });
  assert.ok((await lstat(join(local, 'bin/node'))).isFile());
  assert.deepEqual((await readdir(local)).filter(name => name.startsWith('.pf-node-')), []);
});

test('nodeRefusal: no node, a node too old for the harness\'s engines, no npm, a range it cannot read', async () => {
  assert.deepEqual(nodeRefusal('Pi', '>=22.19.0', {}), { offer: true,
    error: 'PATH 上没有 Node.js（node），Pi 要 Node.js >=22.19.0。可以点「安装 Node.js」，或自己装好后把 node 放到 PATH 上。' });
  assert.deepEqual(nodeRefusal('Pi', '>=22.19.0', { node: '/usr/bin/node', npm: '/usr/bin/npm', version: '18.19.1' }), { offer: true,
    error: 'PATH 上的 Node.js 是 18.19.1（/usr/bin/node），Pi 要 Node.js >=22.19.0。可以点「安装 Node.js」装新的 LTS，或自己换一个版本。' });
  assert.equal(nodeRefusal('Pi', '>=22.19.0', { node: '/x/node', npm: '/x/npm', version: '24.1.0' }), undefined);
  assert.equal(nodeRefusal('Claude Code', undefined, { node: '/x/node', version: '24.1.0' })?.offer, true);
  assert.equal(nodeRefusal('Pi', 'latest', { node: '/x/node', npm: '/x/npm', version: '24.1.0' })?.offer, false);
  // A node that does not answer is what PATH found, said as such.
  const root = await mkdtemp(join(tmpdir(), 'station-node-probe-'));
  try {
    await writeFile(join(root, 'node'), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    const found = await probeNode({ PATH: root });
    assert.equal(found.node, join(root, 'node'));
    assert.match(found.error ?? '', /--version 没有报告版本（退出码 3）/);
    assert.equal(nodeRefusal('Pi', undefined, found)?.offer, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
