import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readlink, rename, rm, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { lookPathSync } from '@polyforge/pf-core/exec';
import { satisfiesRange } from '@polyforge/shared';
import { readMirrorChoice } from './system-packages.ts';
import { record } from './http.ts';
import { download, fail, fetchBytes, messageOf, runFile, StepFailure } from './tool-install.ts';
import type { Origin } from './tool-install.ts';

// The harnesses' Node (设置 › Harness): Pi and Claude Code are the owner's tools and run on the `node` and `npm` the
// station's PATH finds, never on the Node the Bundle brings (that one runs only Polyforge's own programs, by path).
// 「安装 Node.js」 puts nodejs.org's newest LTS into ~/.local (on the state volume): bin/node, bin/npm, bin/npx,
// lib/node_modules/npm and include/node, so `npm i -g` lands in ~/.local without any npmrc. The version comes from
// nodejs.org's index.json and its sha256 from that release's SHASUMS256.txt, both from nodejs.org itself; the tarball
// from 系统软件包 › 下载源 (nodejs.org, or npmmirror's copy). The .tar.gz, not .tar.xz: the image has no xz.

const officialDist = 'https://nodejs.org/dist';
const mirrorDist = 'https://npmmirror.com/mirrors/node';
const scratchPrefix = '.pf-node-';
const maxIndexBytes = 4 * 1024 * 1024;
const maxSumsBytes = 256 * 1024;
const maxTarballBytes = 200 * 1024 * 1024;
const fixedPath = '/usr/local/bin:/usr/bin:/bin';
const run = promisify(execFile);
const nodeOrigin: Origin = { host: 'nodejs.org', name: 'nodejs.org', size: bytes => `${bytes / 1024} KiB`, stallHint: true };

export type NodeTimeouts = { indexMs: number; downloadMs: number; stallMs: number; extractMs: number; probeMs: number };
const defaultTimeouts: NodeTimeouts = { indexMs: 30_000, downloadMs: 20 * 60_000, stallMs: 60_000, extractMs: 120_000, probeMs: 10_000 };

/** The `node` and `npm` a harness runs on: what PATH finds, node's version, or why it does not answer. */
export type HarnessNode = { node?: string; version?: string; npm?: string; error?: string };
export type NodeInstallJob = {
  state: 'running' | 'done' | 'failed'; step: 'resolve' | 'download' | 'verify' | 'extract' | 'check' | 'place'; version?: string;
  received?: number; total?: number; error?: string; detail?: string;
};

/** The PATH a harness child gets: the directory of PATH's node first, then the fixed system path. */
export function harnessPath(found: HarnessNode): string {
  return found.node ? `${dirname(found.node)}:${fixedPath}` : fixedPath;
}

/** PATH's node and npm (as found, links not followed: an nvm link in ~/.local/bin stays that link) and node's version. */
export async function probeNode(env: NodeJS.ProcessEnv = process.env, timeoutMs = defaultTimeouts.probeMs): Promise<HarnessNode> {
  const path = env.PATH ?? '';
  const node = lookPathSync('node', path) ?? undefined;
  const npm = lookPathSync('npm', path) ?? undefined;
  if (!node) return npm ? { npm } : {};
  const ran = await runFile(node, ['--version'], { timeoutMs, env: { PATH: fixedPath, LC_ALL: 'C.UTF-8' } });
  const version = /^v(\d+\.\d+\.\d+)\s*$/.exec(ran.stdout)?.[1];
  return { node, ...(npm ? { npm } : {}),
    ...(version ? { version } : { error: `${node} --version 没有报告版本（${ran.code !== null ? `退出码 ${ran.code}` : ran.error ?? '没有退出'}）。` }) };
}

/**
 * Why a harness that asks for Node `range` (its engines.node; none: any) cannot be installed on `found`, and whether
 * 「安装 Node.js」 would fix it; undefined when it can.
 */
export function nodeRefusal(label: string, range: string | undefined, found: HarnessNode): { error: string; offer: boolean } | undefined {
  const wants = range ? `，${label} 要 Node.js ${range}` : '';
  if (!found.node) return { error: `PATH 上没有 Node.js（node）${wants}。可以点「安装 Node.js」，或自己装好后把 node 放到 PATH 上。`, offer: true };
  if (!found.version) return { error: found.error ?? `PATH 上的 ${found.node} 不能运行。`, offer: true };
  if (range) {
    const ok = satisfiesRange(found.version, range);
    if (ok === undefined) return { error: `读不懂 ${label} 要求的 Node.js 版本「${range}」，没有安装。`, offer: false };
    if (!ok) return { error: `PATH 上的 Node.js 是 ${found.version}（${found.node}）${wants}。可以点「安装 Node.js」装新的 LTS，或自己换一个版本。`, offer: true };
  }
  if (!found.npm) return { error: `PATH 上有 Node.js ${found.version}，但没有 npm${wants ? `（${wants.slice(1)}）` : ''}。可以点「安装 Node.js」。`, offer: true };
}

/** The engines.node of the package installed at `dir` (its package.json), if it names one. */
export function installedEngines(dir: string): string | undefined {
  try {
    const engines = record(record(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')))?.engines);
    return typeof engines?.node === 'string' && engines.node.trim() ? engines.node.trim() : undefined;
  } catch { return; }
}

/** The newest LTS in nodejs.org's index.json that has a Linux build for `arch` (x64 or arm64). */
export function newestLts(index: unknown, arch: 'x64' | 'arm64'): string | undefined {
  if (!Array.isArray(index)) return;
  for (const entry of index) {
    const item = record(entry);
    if (item && item.lts && typeof item.version === 'string' && /^v\d+\.\d+\.\d+$/.test(item.version) &&
        Array.isArray(item.files) && item.files.includes(`linux-${arch}`)) return item.version;
  }
}

export type NodeInstallOptions = {
  home: string;
  /** The station's state directory: 下载源 (system-packages.ts readMirrorChoice). */
  state?: string;
  request?: typeof fetch;
  arch?: string;
  /** nodejs.org's dist and the mirror's (tests serve their own). */
  dist?: { official: string; mirror: string };
  env?: NodeJS.ProcessEnv;
  timeouts?: Partial<NodeTimeouts>;
};

/** 「安装 Node.js」: one install at a time; `start` begins one (or answers the running one), `job` is the last one's view. */
export function createNodeInstall({ home, state, request = fetch, arch = process.arch, dist = { official: officialDist, mirror: mirrorDist },
  env = process.env, timeouts: overrides = {} }: NodeInstallOptions) {
  const timeouts = { ...defaultTimeouts, ...overrides };
  const prefix = join(home, '.local');
  const abort = new AbortController();
  let current: (NodeInstallJob & { done: Promise<void> }) | undefined;

  // A station that died during an install left its scratch directory behind.
  try {
    for (const name of readdirSync(prefix)) if (name.startsWith(scratchPrefix)) rmSync(join(prefix, name), { recursive: true, force: true });
  } catch { /* no ~/.local yet */ }

  /** Moves `from` to `to`, a directory that may exist: the old one is moved aside into `aside` first. */
  async function replace(from: string, to: string, aside: string) {
    await mkdir(dirname(to), { recursive: true, mode: 0o755 });
    if (lstatSync(to, { throwIfNoEntry: false })) await rename(to, aside);
    await rename(from, to);
  }

  async function install(job: NodeInstallJob) {
    const { signal } = abort;
    if (arch !== 'x64' && arch !== 'arm64') fail('platform', `此主机平台（${arch}）没有 nodejs.org 的 Linux 版 Node.js。`);
    const index = await fetchBytes(request, `${dist.official}/index.json`, nodeOrigin, '查询 Node.js 的 LTS 版本', maxIndexBytes,
      timeouts.indexMs, signal);
    let parsed: unknown;
    try { parsed = JSON.parse(index.toString('utf8')); } catch { parsed = undefined; }
    const version = newestLts(parsed, arch);
    if (!version) fail('index', `nodejs.org 的版本列表里没有 linux-${arch} 的 LTS 版本。`, `地址：${dist.official}/index.json`);
    job.version = version;
    const asset = `node-${version}-linux-${arch}.tar.gz`;
    const sums = (await fetchBytes(request, `${dist.official}/${version}/SHASUMS256.txt`, nodeOrigin, '下载 Node.js 的校验和文件',
      maxSumsBytes, timeouts.indexMs, signal)).toString('utf8');
    const expected = sums.split('\n').map(line => /^([0-9a-f]{64})\s+\*?(\S+)\s*$/.exec(line.trim())).find(match => match?.[2] === asset)?.[1];
    if (!expected) fail('checksum', `Node.js ${version} 的校验和文件里没有 ${asset}，已拒绝安装。`, `地址：${dist.official}/${version}/SHASUMS256.txt`);
    const base = state && readMirrorChoice(state) === 'china' ? dist.mirror : dist.official;
    await mkdir(prefix, { recursive: true, mode: 0o755 });
    const scratch = await mkdtemp(join(prefix, scratchPrefix));
    try {
      job.step = 'download';
      const tarball = join(scratch, asset);
      const { digests } = await download(request, `${base}/${version}/${asset}`, tarball, { origin: { ...nodeOrigin, host: new URL(base).host },
        name: 'Node.js', limit: maxTarballBytes, downloadMs: timeouts.downloadMs, stallMs: timeouts.stallMs, signal, hashes: ['sha256'],
        progress: (received, total) => { job.received = received; if (total) job.total = total; } });
      job.step = 'verify';
      const actual = digests.sha256!.toString('hex');
      if (actual !== expected) {
        fail('checksum', `${asset} 与 nodejs.org 的校验和不一致，已拒绝安装。`, `地址：${base}/${version}/${asset}\n期望 sha256：${expected}\n实际 sha256：${actual}`);
      }
      job.step = 'extract';
      const top = `node-${version}-linux-${arch}`;
      const members = ['bin/node', 'bin/npm', 'bin/npx', 'lib/node_modules/npm', 'include/node'].map(member => `${top}/${member}`);
      try {
        await run('tar', ['-xzf', tarball, '-C', scratch, '--no-same-owner', ...members],
          { env: { PATH: fixedPath, LC_ALL: 'C.UTF-8' }, signal, timeout: timeouts.extractMs, maxBuffer: 64 * 1024 });
      } catch (error) {
        if (signal.aborted) throw error;
        fail('extract', `解压 ${asset} 失败。`, messageOf(error));
      }
      const unpacked = join(scratch, top);
      job.step = 'check';
      const ran = await runFile(join(unpacked, 'bin', 'node'), ['--version'], { timeoutMs: timeouts.probeMs, env: { PATH: fixedPath } });
      if (ran.stdout.trim() !== version) {
        fail('check', `下载的 Node.js 报告的版本是「${ran.stdout.trim().slice(0, 40) || '（空）'}」，不是 ${version}，已拒绝安装。`,
          `退出码：${ran.code ?? '无'}${ran.error ? `；${ran.error}` : ''}\n${ran.stderr.slice(-500)}`);
      }
      for (const link of ['npm', 'npx']) {
        const target = await readlink(join(unpacked, 'bin', link)).catch(() => '');
        if (!target.startsWith('../lib/node_modules/npm/')) fail('extract', `${asset} 里的 bin/${link} 不是指向 npm 的链接。`);
      }
      job.step = 'place';
      // npm and the headers first, node last: until node is in place the old one (if any) still finds an npm.
      await replace(join(unpacked, 'lib', 'node_modules', 'npm'), join(prefix, 'lib', 'node_modules', 'npm'), join(scratch, 'old-npm'));
      await replace(join(unpacked, 'include', 'node'), join(prefix, 'include', 'node'), join(scratch, 'old-include'));
      await mkdir(join(prefix, 'bin'), { recursive: true, mode: 0o755 });
      for (const link of ['npm', 'npx']) {
        const temp = join(scratch, `link-${link}`);
        await symlink(await readlink(join(unpacked, 'bin', link)), temp);
        await rename(temp, join(prefix, 'bin', link));
      }
      await rename(join(unpacked, 'bin', 'node'), join(prefix, 'bin', 'node'));
      console.warn(`[harnesses] 已安装 Node.js ${version}（~/.local/bin/node）。`);
    } finally { await rm(scratch, { recursive: true, force: true }).catch(() => {}); }
  }

  /** Starts an install unless one runs; answers the job. */
  function start(): NodeInstallJob {
    if (current?.state === 'running') return view()!;
    const job: NodeInstallJob & { done: Promise<void> } = { state: 'running', step: 'resolve', done: Promise.resolve() };
    current = job;
    job.done = install(job).then(() => { job.state = 'done'; }, (error: unknown) => {
      job.state = 'failed';
      job.error = error instanceof StepFailure ? error.message : abort.signal.aborted ? '主机正在关闭，已中止。' : `安装 Node.js 时出错：${messageOf(error)}`;
      if (error instanceof StepFailure && error.detail) job.detail = error.detail;
      console.error(`[harnesses] 安装 Node.js 失败：${job.error}${job.detail ? `\n${job.detail}` : ''}`);
    });
    return view()!;
  }

  function view(): NodeInstallJob | undefined {
    if (!current) return;
    const { done: _done, ...job } = current;
    return { ...job };
  }

  async function close() {
    abort.abort();
    await current?.done;
  }

  return { start, view, close, get busy() { return current?.state === 'running'; }, get done() { return current?.done; },
    probe: () => probeNode(env, timeouts.probeMs) };
}
