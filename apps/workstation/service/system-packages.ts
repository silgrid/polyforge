import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { componentsMissingPrefix } from './engine-state.ts';
import { readDeclaration } from './env-declaration.ts';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';
import { bundleBootstrap, bundleSupervised, hostRoute } from './supervisor.ts';
import { messageOf, passEnv, proxyKeys, reapRecorded, redactedTail, runFile, runLong, seconds, urlCredentials } from './tool-install.ts';

// 设置 → 主机 → 开发环境 → 系统软件包: Ubuntu packages installed with apt-get into the host container itself, where a
// rebuilt container (an image upgrade, a reinstall) no longer has them. The image carries only Ubuntu and stage 0, so
// what the host wants is the union of three sources, joined only here and never stored together: the default list
// (defaultAptPackages, by Ubuntu codename, plus gh through 设置 › Git 与 GitHub's installer into ~/.local/bin, since
// Ubuntu's gh is old and /usr/bin would shadow a newer one), the owner's list (<state>/system-packages.json
// `{"schema":1,"auto":true,"packages":[…]}`, the switch 「主机启动后自动重装」 beside it) and the systemPackages each
// enabled workspace's repositories declare (.repo/<repo>/.polyforge/environment.json). With the switch on (the
// default) the station, once it is up, installs in the background what the union names and the container lacks: not
// on the start's path, no part of the launcher's health gate, one attempt per station — a failure only shows here and
// in 健康检查, whose 全部重装 retries. Until the default list's apt part is installed the station does not start its
// engine (components(): 「组件未装好」), so a host without git or python3 claims no work and refuses an upgrade. apt-get needs root: only a station that runs as root installs (the Mac's own host, a Linux host installed
// by root); any other says how to switch and installs nothing (owner 12-05: no privilege helper). Only inside the host
// container (under the Bundle launcher), never on a development machine.
// A job: `dpkg --configure -a` (an interrupted one finishes), `apt-get update --error-on=any` (an offline update fails
// instead of exiting 0 with warnings) against a sources list this station writes — 下载源 (<state>/host-env.json):
// 国内镜像 is USTC's mirror, 官方源 archive/security.ubuntu.com (ports.ubuntu.com for arm64), both signed by the image's
// Ubuntu keyring, which apt checks — then `apt-get install -y --no-install-recommends -- <names>`. Names are Debian
// package names only (no option, version, release or path); apt-get gets a fixed environment and the proxy, never a
// service secret. One job at a time, in its own process group (its pid recorded, a leftover killed by the next station).
// 清单外的包 (rc.1 #310 B16): on a root host the view also offers what a terminal or an agent installed with apt and
// the list lacks, so a rebuilt container gets it back too. The container's apt history (/var/log/apt/history.log and
// its rotated .gz) holds only what came after the container was made — the image's build removes /var/log/apt — so its
// installs asked for by name (not `automatic`), less what a later Remove/Purge took, less this station's own jobs
// (their command line names a `pf-apt-` sources list), still marked as asked for (`apt-mark showmanual`) and not on
// the list, are `unlisted`. 加入清单 (`{action:'adopt', names}`) records offered names without running apt. Not seen:
// a .deb installed with dpkg -i, pip's or npm's packages. A host that does not run as root is offered nothing: it
// could not reinstall them.
// GET/POST /api/host/system-packages: a host login cookie (a step agent never holds one, so it cannot reach this route),
// an explicit Origin for the POST, admitted as a write. apt is run by this station only, never on a step agent's ask.

export const hostSystemPackagesRoute = '/api/host/system-packages';
export const listFile = 'system-packages.json';
const pidFileName = 'system-packages.pid';
/** A Debian package name (policy §5.6.1): lowercase letters, digits, `+ - .`, two or more, starting with a letter or digit. */
export const packageNamePattern = /^[a-z0-9][a-z0-9+.-]{1,63}$/;
const maxNames = 32;
/**
 * The default list's apt part by Ubuntu codename (versions follow the release's archive, which drops old patch
 * releases; 健康检查 shows what is installed). gh is the default list's too, installed apart (github.ts).
 */
export const defaultAptPackages: Readonly<Record<string, readonly string[]>> = {
  noble: ['git', 'openssh-client', 'curl', 'python3', 'unzip', 'build-essential', 'libatomic1'],
};
const maxLogLines = 2000;
const maxLineChars = 500;
const actions = new Set(['install', 'reinstall', 'forget', 'auto', 'mirror', 'cancel', 'adopt']);
/** The names 清单外的包 offers at most. */
const maxUnlisted = 64;

export type SystemPackagesTimeouts = { configureMs: number; updateMs: number; installMs: number; queryMs: number };
const defaultTimeouts: SystemPackagesTimeouts = { configureMs: 10 * 60_000, updateMs: 10 * 60_000, installMs: 60 * 60_000, queryMs: 30_000 };

const mirrorFile = 'host-env.json';
export type MirrorChoice = 'china' | 'official';
/**
 * 下载源 as <state>/host-env.json keeps it (国内镜像 when none or unreadable): the Ubuntu sources here and the Node.js
 * download of 安装 Node.js (node-install.ts), one switch for both.
 */
export function readMirrorChoice(state: string): MirrorChoice {
  try {
    return record(JSON.parse(readFileSync(join(state, mirrorFile), 'utf8')))?.mirror === 'official' ? 'official' : 'china';
  } catch { return 'china'; }
}

type Support = 'ok' | 'not-root' | 'unsupported';
type Step = 'configure' | 'update' | 'install';
type JobState = 'running' | 'done' | 'failed' | 'cancelled';
export type PackageRow = { name: string; installed: boolean; version?: string };
/** `source`: the first of the default list, the owner's list and a repository's declaration that names it; `repos` the declaring ones. */
export type WantedRow = PackageRow & { source: 'default' | 'list' | 'repo'; repos?: string[] };
/** A repository's declared systemPackages (`<workspace name>/<repo>`), or why they could not be read. */
export type DeclaredPackages = { repo: string; names: string[] } | { repo: string; error: string };
export type SystemPackagesJob = {
  id: string; action: 'install' | 'reinstall'; names: string[]; trigger: 'page' | 'start'; step: Step; state: JobState;
  elapsedMs: number; error?: string; detail?: string; log: string[];
};
/** GET /api/host/system-packages (what 开发环境 › 系统软件包 and 健康检查 build on). */
export type SystemPackagesView = {
  support: Support;
  /** Why not `ok`: a fixed code and its sentence. */
  reason?: string; message?: string;
  /** 主机启动后自动重装. */
  auto: boolean;
  mirror: MirrorChoice;
  /** The union (default list, the owner's list, the repositories' declarations), each name with dpkg's verdict here. */
  packages: WantedRow[];
  missing: string[];
  /** Each enabled workspace's repository that declares systemPackages, or why it could not be read. */
  declared?: DeclaredPackages[];
  /** gh, the default list's one install outside apt: ready, or why not (absent where this host does not install). */
  gh?: { ready: boolean; error?: string };
  /** 「组件未装好」: the default list's apt part this container lacks (the engine waits for it); absent when complete. */
  components?: { missing: string[]; message: string };
  queryError?: string;
  /** 清单外的包: what a terminal or an agent installed with apt and the list lacks (root hosts; absent when none). */
  unlisted?: string[];
  /** This station's automatic reinstall attempt, including why it has not run. */
  startup?: { state: 'waiting' | 'checking' | 'running' | 'done' | 'failed' | 'skipped'; reason?: string; message?: string };
  /** The running or last job (kept until the next one). */
  job?: SystemPackagesJob;
};

type Job = Omit<SystemPackagesJob, 'elapsedMs' | 'log'> & { started: number; ended?: number; log: string[]; abort: AbortController;
  done: Promise<void> };
type List = { auto: boolean; packages: string[] };

/** The sentences of the fixed codes. */
export const codeText: Record<string, string> = {
  'not-root': '装系统软件包需要以 root 运行的主机。Linux 主机：在服务器上以 root（或经 sudo）用同一个 ' +
    '--data-dir 重跑安装器 install-workstation.sh --upgrade，主机改以 root 运行，会话和数据都保留；Mac 请更新应用后重启本机主机。',
  'not-supervised': '此主机不由 Bundle 引导程序运行，不能安装系统软件包。',
  'supervisor-pending': 'Bundle 控制 socket 尚未就绪，等待启动器完成健康探测。',
  'auto-off': '主机启动后自动重装已关闭。',
  'empty-list': '系统软件包清单为空。',
  'already-installed': '清单中的系统软件包都已安装。',
  'query-failed': '无法确认清单中缺少哪些系统软件包，未执行自动重装。',
  platform: '此主机的平台不能安装系统软件包（只支持 Linux amd64 与 arm64）。',
  'not-ubuntu': '主机系统不是带 Ubuntu 软件源签名的 Ubuntu，不能安装系统软件包。',
  'operation-in-progress': '主机正在安装系统软件包，请稍后再试。',
  'no-job': '没有进行中的安装。',
  'not-listed': '清单里没有这个软件包。',
  'not-unlisted': '这些软件包不在「清单外的包」里，请刷新后再试。',
};
const sentence = (code: string) => codeText[code] ?? code;

/** Valid names from a request or the list file, in order, each once; undefined when `strict` and one is not valid. */
function namesFrom(value: unknown, strict: boolean): string[] | undefined {
  if (!Array.isArray(value)) return strict ? undefined : [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !packageNamePattern.test(item)) {
      if (strict) return;
      continue;
    }
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/** The Ubuntu archive `mirror` names for `arch` (no trailing slash). */
export function ubuntuArchive(arch: 'amd64' | 'arm64', mirror: MirrorChoice): string {
  const ports = arch === 'arm64';
  return mirror === 'china' ? `https://mirrors.ustc.edu.cn/${ports ? 'ubuntu-ports' : 'ubuntu'}`
    : ports ? 'http://ports.ubuntu.com/ubuntu-ports' : 'http://archive.ubuntu.com/ubuntu';
}

/** The sources list for `codename` on `arch` from `mirror`, signed by `keyring`. */
export function aptSources(codename: string, arch: 'amd64' | 'arm64', mirror: MirrorChoice, keyring: string): string {
  const components = 'main restricted universe multiverse';
  const ports = arch === 'arm64';
  const base = ubuntuArchive(arch, mirror);
  const security = mirror === 'official' && !ports ? 'http://security.ubuntu.com/ubuntu' : base;
  return [[base, codename], [base, `${codename}-updates`], [security, `${codename}-security`]]
    .map(([uri, suite]) => `deb [signed-by=${keyring}] ${uri} ${suite} ${components}\n`).join('');
}

/**
 * The names apt's history (its files' texts, oldest first) shows were installed by asking for them and are still there
 * by that history: each `Install:` entry's names without `automatic`, unless a later `Remove:` or `Purge:` names them;
 * an entry whose command line carries `ownMark` (this station's own jobs) adds nothing.
 */
export function aptHistoryInstalls(texts: readonly string[], ownMark = 'pf-apt-'): string[] {
  const names = new Set<string>();
  const packagesOf = (line: string) => [...line.matchAll(/([a-z0-9][a-z0-9+.-]+)(?::[a-z0-9-]+)? \(([^)]*)\)/g)]
    .map(([, name, version]) => ({ name: name!, automatic: /, automatic$/.test(version!) }));
  for (const text of texts) {
    for (const block of text.split(/\n\s*\n/)) {
      const field = (key: string) => new RegExp(`^${key}: (.*)$`, 'm').exec(block)?.[1];
      const own = field('Commandline')?.includes(ownMark) ?? false;
      if (!own) for (const { name, automatic } of packagesOf(field('Install') ?? '')) if (!automatic) names.add(name);
      for (const key of ['Remove', 'Purge']) for (const { name } of packagesOf(field(key) ?? '')) names.delete(name);
    }
  }
  return [...names];
}

/** apt's history files in `dir`, oldest first (history.log.N.gz, highest N first, then history.log); unreadable ones left out. */
async function aptHistoryTexts(dir: string): Promise<string[]> {
  let entries: string[];
  try { entries = await readdir(dir); } catch { return []; }
  const rotated = entries.flatMap(name => {
    const found = /^history\.log\.(\d+)(\.gz)?$/.exec(name);
    return found ? [{ name, n: Number(found[1]), gz: Boolean(found[2]) }] : [];
  }).sort((a, b) => b.n - a.n);
  const texts: string[] = [];
  for (const file of [...rotated, ...(entries.includes('history.log') ? [{ name: 'history.log', n: 0, gz: false }] : [])]) {
    try {
      const bytes = await readFile(join(dir, file.name));
      texts.push((file.gz ? gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }) : bytes).toString('utf8'));
    } catch { /* unreadable: left out */ }
  }
  return texts;
}

/** What apt-get printed, as the page's one sentence. */
export function aptFailure(step: Step, output: string, code: number | null, timedOut: boolean, timeoutMs: number): string {
  if (timedOut) return `${step === 'install' ? '安装' : '更新软件源'}超过 ${seconds(timeoutMs)}没有完成，已中止。`;
  const resolving = /Temporary failure resolving '([^']+)'/.exec(output) ?? /Could not resolve '([^']+)'/.exec(output);
  if (resolving) return `主机解析不了 ${resolving[1]} 的地址（DNS），没能更新 Ubuntu 软件源。请检查主机网络或代理后重试。`;
  const connect = /(?:Could not connect to|Failed to connect to|Unable to connect to) ([^\s:()]+)/.exec(output);
  if (connect) return `主机连不上 ${connect[1]}，没能更新 Ubuntu 软件源。请检查主机网络或代理后重试。`;
  const unknown = /Unable to locate package (\S+)/.exec(output);
  if (unknown) return `Ubuntu 软件源里没有 ${unknown[1]}。`;
  if (/No space left on device/.test(output)) return '主机容器的磁盘空间不足，没能装完。';
  if (/Could not get lock|Unable to acquire the dpkg frontend lock/.test(output)) return '主机上另一个 apt 或 dpkg 正在运行，请稍后再试。';
  if (step === 'update') return `没能更新 Ubuntu 软件源（apt-get 退出码 ${code ?? '无'}）。请检查主机网络或代理后重试。`;
  if (step === 'configure') return `没能修复上次中断的安装（dpkg 退出码 ${code ?? '无'}）。`;
  return `安装系统软件包失败（apt-get 退出码 ${code ?? '无'}）。`;
}

export type SystemPackagesOptions = {
  /** The station's state directory: the list, the running job's pid file. */
  state: string;
  /** The bootstrap whose presence (with the launcher's control socket) marks the host container; tests point it at a fake. */
  bootstrap?: string;
  /** The user the station runs as (process.getuid()). */
  uid?: number;
  platform?: string;
  arch?: string;
  osRelease?: string;
  /** The image's Ubuntu archive keyring, the sources' signed-by. */
  keyring?: string;
  bin?: { aptGet: string; dpkg: string; dpkgQuery: string; aptMark: string };
  /** apt's log directory (history.log): 清单外的包. */
  aptLog?: string;
  /** Where the proxy variables come from. */
  env?: NodeJS.ProcessEnv;
  /** Where a job's sources list is written (a fresh directory, removed after the job). */
  tmp?: string;
  /** The enabled workspaces' directories (their .repo/<repo>/.polyforge/environment.json declare systemPackages). */
  workspaces?: () => readonly string[] | undefined;
  /** gh's installer (github.ts ensureGh); none: gh is not this module's. */
  gh?: { ensureGh: () => Promise<{ ready: boolean; error?: string }> };
  timeouts?: Partial<SystemPackagesTimeouts>;
};

export function createSystemPackages({ state, bootstrap = bundleBootstrap, uid = process.getuid?.() ?? -1,
  platform = process.platform, arch = process.arch, osRelease = '/etc/os-release',
  keyring = '/usr/share/keyrings/ubuntu-archive-keyring.gpg',
  bin = { aptGet: '/usr/bin/apt-get', dpkg: '/usr/bin/dpkg', dpkgQuery: '/usr/bin/dpkg-query', aptMark: '/usr/bin/apt-mark' },
  aptLog = '/var/log/apt', env: baseEnv = process.env, tmp = tmpdir(), workspaces = () => [], gh, timeouts: overrides = {} }: SystemPackagesOptions) {
  const timeouts = { ...defaultTimeouts, ...overrides };
  const listPath = join(state, listFile);
  const pidFile = join(state, pidFileName);
  const closing = new AbortController();
  let job: Job | undefined;
  let started = false;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let startupState: SystemPackagesView['startup'];
  let quick: Promise<unknown> | undefined;
  let ghState: { ready: boolean; error?: string } | undefined;
  const settled = new Set<() => void>();
  const now = () => performance.now();

  // A station that died during a job left apt-get or dpkg running: stop it; the next job's dpkg --configure -a repairs.
  const reaped = reapRecorded(pidFile);
  if (reaped) console.warn(`[system-packages] 已结束上一个主机进程留下的 apt 进程（pid ${reaped}）。`);

  function codename(): string | undefined {
    let text: string;
    try { text = readFileSync(osRelease, 'utf8'); } catch { return; }
    const field = (key: string) => new RegExp(`^${key}="?([^"\\n]*)"?$`, 'm').exec(text)?.[1];
    if (field('ID') !== 'ubuntu') return;
    const name = field('VERSION_CODENAME') || field('UBUNTU_CODENAME');
    return name && /^[a-z]{2,32}$/.test(name) ? name : undefined;
  }

  const debArch = (): 'amd64' | 'arm64' | undefined => arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined;

  /** Whether this station installs: ok, or the code of why not. */
  function support(): { support: Support; reason?: string } {
    if (platform !== 'linux' || !debArch()) return { support: 'unsupported', reason: 'platform' };
    if (!bundleSupervised(bootstrap, state)) return { support: 'unsupported', reason: 'not-supervised' };
    let signed = false;
    try { signed = statSync(keyring).isFile(); } catch { /* no keyring: apt could check nothing */ }
    if (!codename() || !signed) return { support: 'unsupported', reason: 'not-ubuntu' };
    if (uid !== 0) return { support: 'not-root', reason: 'not-root' };
    return { support: 'ok' };
  }

  function readList(): List {
    let doc: Data | undefined;
    try { doc = record(JSON.parse(readFileSync(listPath, 'utf8'))); } catch { /* none, or unreadable: empty, switch on */ }
    return { auto: doc?.auto !== false, packages: namesFrom(doc?.packages, false) ?? [] };
  }

  async function writeList(list: List): Promise<void> {
    const pending = `${listPath}.${process.pid}-${randomUUID()}`;
    try {
      await writeFile(pending, `${JSON.stringify({ schema: 1, auto: list.auto, packages: list.packages })}\n`, { mode: 0o600, flag: 'wx' });
      await rename(pending, listPath);
    } finally { await rm(pending, { force: true }); }
  }

  async function writeMirror(choice: MirrorChoice): Promise<void> {
    const path = join(state, mirrorFile);
    const pending = `${path}.${process.pid}-${randomUUID()}`;
    try {
      await writeFile(pending, `${JSON.stringify({ mirror: choice })}\n`, { mode: 0o600, flag: 'wx' });
      await rename(pending, path);
    } finally { await rm(pending, { force: true }); }
  }

  /** What the default list's apt part names on this Ubuntu (none on another system). */
  function defaults(): string[] {
    return [...(defaultAptPackages[codename() ?? ''] ?? [])];
  }

  /** The enabled workspaces' repositories' systemPackages, each repository once per workspace. */
  function declared(): DeclaredPackages[] {
    const out: DeclaredPackages[] = [];
    for (const workspace of workspaces() ?? []) {
      let repos: string[];
      try { repos = readdirSync(join(workspace, '.repo'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort(); }
      catch { continue; }
      for (const repo of repos) {
        const read = readDeclaration(join(workspace, '.repo', repo));
        const name = `${basename(workspace)}/${repo}`;
        if (!read) continue;
        if ('error' in read) out.push({ repo: name, error: read.error });
        else if (read.declaration.systemPackages.length) out.push({ repo: name, names: read.declaration.systemPackages });
      }
    }
    return out;
  }

  /** The union in order — the default list, the owner's list, the declarations — each name once with its first source. */
  function wanted(list: List, repos: DeclaredPackages[]): Omit<WantedRow, 'installed' | 'version'>[] {
    const rows = new Map<string, Omit<WantedRow, 'installed' | 'version'>>();
    for (const name of defaults()) rows.set(name, { name, source: 'default' });
    for (const name of list.packages) if (!rows.has(name)) rows.set(name, { name, source: 'list' });
    for (const entry of repos) {
      if ('error' in entry) continue;
      for (const name of entry.names) {
        const row = rows.get(name) ?? { name, source: 'repo' as const };
        rows.set(name, { ...row, repos: [...row.repos ?? [], entry.repo] });
      }
    }
    return [...rows.values()];
  }

  /** dpkg's verdict for each of `names` in this container (dpkg-query needs no root). */
  async function query(names: string[]): Promise<{ rows: PackageRow[]; error?: string }> {
    if (!names.length) return { rows: [] };
    const ran = await runFile(bin.dpkgQuery, ['-W', '-f=${Package}|${db:Status-Abbrev}|${Version}\n', ...names],
      { timeoutMs: timeouts.queryMs, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C.UTF-8' } });
    const found = new Map<string, { installed: boolean; version?: string }>();
    for (const line of ran.stdout.split('\n')) {
      const [name, status, version] = line.split('|');
      if (!name || status === undefined) continue;
      found.set(name, { installed: status[1] === 'i', ...(version ? { version } : {}) });
    }
    const rows = names.map(name => ({ name, installed: found.get(name)?.installed ?? false,
      ...(found.get(name)?.installed && found.get(name)?.version ? { version: found.get(name)!.version } : {}) }));
    // Exit 1 only names the missing ones; anything else (no dpkg-query, a timeout) is a read that failed.
    const error = ran.code === 0 || (ran.code === 1 && !ran.timedOut) ? undefined
      : `无法读取已安装的系统软件包（dpkg-query${ran.code !== null ? ` 退出码 ${ran.code}` : ''}${ran.error ? `：${ran.error}` : ''}）。`;
    return { rows, ...(error ? { error } : {}) };
  }

  /** 清单外的包: what apt's history shows was asked for, apt still marks as asked for, and the list lacks. */
  async function unlisted(list: string[]): Promise<string[]> {
    const asked = aptHistoryInstalls(await aptHistoryTexts(aptLog)).filter(name => packageNamePattern.test(name) && !list.includes(name));
    if (!asked.length) return [];
    const ran = await runFile(bin.aptMark, ['showmanual'], { timeoutMs: timeouts.queryMs, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C.UTF-8' } });
    if (ran.code !== 0) return [];
    const manual = new Set(ran.stdout.split('\n').map(line => line.trim()));
    return asked.filter(name => manual.has(name)).slice(0, maxUnlisted);
  }

  function jobView(current: Job): SystemPackagesJob {
    return { id: current.id, action: current.action, names: current.names, trigger: current.trigger, step: current.step,
      state: current.state, elapsedMs: Math.round((current.ended ?? now()) - current.started),
      ...(current.error ? { error: current.error } : {}), ...(current.detail ? { detail: current.detail } : {}), log: [...current.log] };
  }

  async function view(): Promise<SystemPackagesView> {
    // The job and the startup as they stood when the list was read: a job that ends while dpkg-query runs shows in the
    // next view, never as done beside the rows of the list from before it.
    const current = job ? jobView(job) : undefined;
    const startup = startupState;
    const { support: verdict, reason } = support();
    const list = readList();
    const repos = declared();
    const rows = wanted(list, repos);
    const names = rows.map(row => row.name);
    const [read, offered] = await Promise.all([platform === 'linux' && verdict !== 'unsupported' ? query(names)
      : { rows: names.map(name => ({ name, installed: false })) },
      verdict === 'ok' ? unlisted([...names]) : []]);
    const packages = rows.map((row, index) => ({ ...row, ...read.rows[index]!, name: row.name }));
    const lacking = gated() && !('error' in read && read.error)
      ? packages.filter(row => row.source === 'default' && !row.installed).map(row => row.name) : [];
    return {
      support: verdict, ...(reason ? { reason, message: sentence(reason) } : {}), auto: list.auto, mirror: readMirrorChoice(state),
      packages, missing: packages.filter(row => !row.installed).map(row => row.name),
      ...('error' in read && read.error ? { queryError: read.error } : {}), ...(offered.length ? { unlisted: offered } : {}),
      ...(repos.length ? { declared: repos } : {}), ...(ghState ? { gh: ghState } : {}),
      ...(lacking.length ? { components: { missing: lacking, message: componentsText(lacking) } } : {}),
      ...(startup ? { startup } : {}), ...(current ? { job: current } : {}),
    };
  }

  /** Whether the engine waits for the default list here: a host container (its bootstrap) that installs, run as root. */
  function gated(): boolean {
    const { support: verdict, reason } = support();
    return verdict === 'ok' || (reason === 'not-supervised' && statIsFile(bootstrap) && uid === 0 && Boolean(codename()));
  }

  /** 「组件未装好」 with what is missing and what happens about it now. */
  function componentsText(lacking: string[]): string {
    const state = running() ? '正在后台安装' : job?.state === 'failed' && job.error ? `安装失败：${job.error.replace(/[。.]$/, '')}，去健康检查重试`
      : '去健康检查安装';
    return `${componentsMissingPrefix}：缺 ${lacking.join('、')}（${state}）。`;
  }

  /**
   * What keeps the engine from starting here: 「组件未装好」 while the default list's apt part is not installed in this
   * container; undefined when it is, or where this station installs nothing (a development machine, a host not root).
   * A host container counts by its bootstrap alone: at the station's first start the launcher's control socket is not
   * open yet, and the gate must hold then too.
   */
  async function components(): Promise<string | undefined> {
    if (!gated()) return;
    const names = defaults();
    const read = await query(names);
    if (read.error) return;
    const lacking = read.rows.filter(row => !row.installed).map(row => row.name);
    return lacking.length ? componentsText(lacking) : undefined;
  }

  /** One line of apt's output for the log: escapes gone, a URL's credentials masked, at most maxLineChars. */
  function logLine(current: Job, line: string) {
    let out = stripVTControlCharacters(line).trimEnd();
    out = out.replace(urlCredentials[0], urlCredentials[1]);
    if (!out) return;
    current.log.push(out.length > maxLineChars ? `${out.slice(0, maxLineChars)}…` : out);
    if (current.log.length > maxLogLines) current.log.splice(0, current.log.length - maxLogLines);
  }

  /** Runs one step's command; its output goes to the log; a failure throws the page's sentence. */
  async function step(current: Job, name: Step, file: string, args: string[], timeoutMs: number, signal: AbortSignal): Promise<void> {
    current.step = name;
    logLine(current, `$ ${[file.split('/').at(-1), ...args].join(' ')}`);
    let consumed = 0;
    let partial = '';
    const env = passEnv({ PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', DEBIAN_FRONTEND: 'noninteractive',
      HOME: baseEnv.HOME || '/root' }, baseEnv, proxyKeys);
    const ended = await runLong(file, args, { env, signal, timeoutMs, maxOutput: 8 * 1024 * 1024, pidFile,
      pidFileError: '[system-packages] 无法记录 apt 进程', onOutput: (_stdout, output) => {
        const lines = (partial + output.slice(consumed).replace(/\r(?!\n)/g, '\n')).split('\n');
        consumed = output.length;
        partial = lines.pop() ?? '';
        for (const line of lines) logLine(current, line);
      } });
    if (partial) logLine(current, partial);
    signal.throwIfAborted();
    if (ended.code === 0) return;
    const error = new Error(aptFailure(name, ended.output, ended.code, ended.timedOut, timeoutMs)) as Error & { detail?: string };
    error.detail = [`步骤：${[file.split('/').at(-1), ...args].join(' ')}`,
      `退出码：${ended.code ?? '无'}${ended.signal ? `（信号 ${ended.signal}）` : ''}${ended.error ? `；${ended.error}` : ''}`,
      '--- 输出末尾 ---', redactedTail(ended.output, [urlCredentials])].join('\n');
    throw error;
  }

  async function run(current: Job): Promise<void> {
    const signal = AbortSignal.any([current.abort.signal, closing.signal]);
    const dir = await mkdtemp(join(tmp, 'pf-apt-'));
    try {
      const sources = join(dir, 'sources.list');
      await writeFile(sources, aptSources(codename()!, debArch()!, readMirrorChoice(state), keyring), { mode: 0o644 });
      const options = ['-o', `Dir::Etc::SourceList=${sources}`, '-o', `Dir::Etc::SourceParts=${join(dir, 'none')}`];
      await step(current, 'configure', bin.dpkg, ['--configure', '-a'], timeouts.configureMs, signal);
      await step(current, 'update', bin.aptGet, [...options, 'update', '--error-on=any'], timeouts.updateMs, signal);
      await step(current, 'install', bin.aptGet, [...options, 'install', '-y', '--no-install-recommends',
        '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold', '--', ...current.names], timeouts.installMs, signal);
      const after = await query(current.names);
      const absent = after.rows.filter(row => !row.installed).map(row => row.name);
      if (absent.length) throw new Error(`apt-get 已结束，但 ${absent.join('、')} 仍未装上。`);
      if (current.action === 'install') {
        const list = readList();
        await writeList({ auto: list.auto, packages: [...list.packages, ...current.names.filter(name => !list.packages.includes(name))] });
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  function launch(action: 'install' | 'reinstall', names: string[], trigger: 'page' | 'start'): Job {
    const current: Job = { id: randomUUID(), action, names, trigger, step: 'configure', state: 'running', started: now(), log: [],
      abort: new AbortController(), done: Promise.resolve() };
    job = current;
    current.done = run(current).then(() => { current.state = 'done'; }, (error: unknown) => {
      if (current.abort.signal.aborted || closing.signal.aborted) {
        current.state = 'cancelled';
        return;
      }
      current.state = 'failed';
      current.error = error instanceof Error ? error.message : messageOf(error);
      const detail = (error as { detail?: string }).detail;
      if (detail) current.detail = detail;
      console.error(`[system-packages] ${trigger === 'start' ? '启动后自动重装' : '安装'}失败：${current.error}${detail ? `\n${detail}` : ''}`);
    }).finally(() => {
      current.ended = now();
      for (const listener of settled) listener();
    });
    return current;
  }

  const running = () => job?.state === 'running';
  const busyRefusal = () => new HttpError(409, sentence('operation-in-progress'), { code: 'operation-in-progress' });

  function requireOk() {
    const { support: verdict, reason } = support();
    if (verdict !== 'ok') throw new HttpError(409, sentence(reason!), { code: reason });
  }

  async function act(input: Data, verify: () => void): Promise<SystemPackagesView> {
    const { action } = input;
    const keys = Object.keys(input);
    const shape = action === 'install' || action === 'adopt' ? keys.length === 2 && 'names' in input
      : action === 'forget' ? keys.length === 2 && 'name' in input
      : action === 'auto' ? keys.length === 2 && typeof input.on === 'boolean'
      : action === 'mirror' ? keys.length === 2 && (input.mirror === 'china' || input.mirror === 'official') : keys.length === 1;
    if (typeof action !== 'string' || !actions.has(action) || !shape) {
      throw new HttpError(400, 'Expected action install {names}, adopt {names}, reinstall, forget {name}, auto {on}, mirror {china|official} or cancel.');
    }
    if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
    verify();
    if (quick) throw busyRefusal();
    if (action === 'cancel') {
      if (!running()) throw new HttpError(409, sentence('no-job'), { code: 'no-job' });
      job!.abort.abort();
      await job!.done;
      return view();
    }
    if (running()) throw busyRefusal();
    if (action === 'install') {
      const names = namesFrom(input.names, true);
      if (!names?.length || names.length > maxNames || (input.names as unknown[]).length > maxNames) {
        throw new HttpError(400, `软件包名只能含小写字母、数字和 + - .，至少两个字符，每次 1 到 ${maxNames} 个。`);
      }
      requireOk();
      launch('install', names, 'page');
      return view();
    }
    if (action === 'reinstall') {
      requireOk();
      const missing = (await query(wanted(readList(), declared()).map(row => row.name))).rows.filter(row => !row.installed).map(row => row.name);
      verify();
      if (running()) throw busyRefusal();
      if (missing.length) launch('reinstall', missing, 'page');
      return view();
    }
    let adopt: string[] | undefined;
    if (action === 'adopt') {
      adopt = namesFrom(input.names, true);
      if (!adopt?.length || adopt.length > maxUnlisted || (input.names as unknown[]).length > maxUnlisted) {
        throw new HttpError(400, `软件包名只能含小写字母、数字和 + - .，至少两个字符，每次 1 到 ${maxUnlisted} 个。`);
      }
      requireOk();
    }
    const pending = (async () => {
      if (action === 'mirror') return writeMirror(input.mirror as MirrorChoice);
      const list = readList();
      if (action === 'auto') return writeList({ ...list, auto: input.on as boolean });
      if (adopt) {
        const offered = await unlisted(list.packages);
        if (adopt.some(name => !offered.includes(name))) throw new HttpError(409, sentence('not-unlisted'), { code: 'not-unlisted' });
        const now = readList();
        return writeList({ ...now, packages: [...now.packages, ...adopt.filter(name => !now.packages.includes(name))] });
      }
      if (typeof input.name !== 'string' || !list.packages.includes(input.name)) {
        throw new HttpError(409, sentence('not-listed'), { code: 'not-listed' });
      }
      return writeList({ ...list, packages: list.packages.filter(name => name !== input.name) });
    })();
    quick = pending;
    try { await pending; } finally { quick = undefined; }
    return view();
  }

  function startupStatus(state: NonNullable<SystemPackagesView['startup']>['state'], reason?: string): void {
    if (startupState?.state === state && startupState.reason === reason) return;
    startupState = { state, ...(reason ? { reason, message: sentence(reason) } : {}) };
    if (reason) console.warn(`[system-packages] 启动后自动重装未执行（${reason}）：${sentence(reason)}`);
  }

  // The launcher opens control.sock only after the station passes its health gate; waiting must not hold that gate.
  function startup(): void {
    if (started) return;
    started = true;
    const retry = () => {
      if (closing.signal.aborted) return;
      startupTimer = setTimeout(() => { startupTimer = undefined; void check(); }, 1000);
      startupTimer.unref();
    };
    const check = async () => {
      if (closing.signal.aborted) return;
      try {
        const list = readList();
        const names = wanted(list, declared()).map(row => row.name);
        if (!list.auto || !names.length) {
          startupStatus('skipped', !list.auto ? 'auto-off' : 'empty-list');
          return;
        }
        const verdict = support();
        if (verdict.support !== 'ok') {
          if (verdict.reason === 'not-supervised' && statIsFile(bootstrap)) {
            startupStatus('waiting', 'supervisor-pending');
            retry();
          } else startupStatus('skipped', verdict.reason);
          return;
        }
        if (running() || quick) { retry(); return; }
        startupStatus('checking');
        const read = await query(names);
        if (closing.signal.aborted) return;
        if (read.error) { startupStatus('skipped', 'query-failed'); return; }
        if (running() || quick) { retry(); return; }
        const ready = support();
        if (ready.support !== 'ok') {
          if (ready.reason === 'not-supervised' && statIsFile(bootstrap)) {
            startupStatus('waiting', 'supervisor-pending');
            retry();
          } else startupStatus('skipped', ready.reason);
          return;
        }
        const missing = read.rows.filter(row => !row.installed).map(row => row.name);
        if (!missing.length) {
          startupStatus('skipped', 'already-installed');
          void ensureGh();
          return;
        }
        console.log(`[system-packages] 容器里缺少 ${missing.join('、')}，开始自动安装。`);
        startupStatus('running');
        const current = launch('reinstall', missing, 'start');
        void current.done.then(() => {
          if (closing.signal.aborted) return;
          startupStatus(current.state === 'done' ? 'done' : 'failed');
          if (current.state === 'done') console.log(`[system-packages] 启动后自动安装完成：${missing.join('、')}。`);
          void ensureGh();
        });
      } catch (error) {
        startupStatus('failed', 'query-failed');
        console.error(`[system-packages] 自动重装没能开始：${messageOf(error)}`);
      }
    };
    void check();
  }

  /** gh after the apt part (its installer needs tar and the network, no apt): its outcome shows in the view. */
  async function ensureGh(): Promise<void> {
    if (!gh || closing.signal.aborted) return;
    try { ghState = await gh.ensureGh(); }
    catch (error) { ghState = { ready: false, error: messageOf(error) }; }
    if (!ghState.ready) console.error(`[system-packages] gh 没有装好：${ghState.error ?? '未知原因'}`);
  }

  function statIsFile(path: string): boolean {
    try { return statSync(path).isFile(); } catch { return false; }
  }

  /** GET and POST of /api/host/system-packages. POST is a write (station.ts admits it). */
  const handle = hostRoute(hostSystemPackagesRoute, 'system packages route', 4096, { get: () => view(), async post(input, verify) {
    verify();
    return [200, await act(input, verify)];
  } });

  async function close(): Promise<void> {
    closing.abort();
    if (startupTimer) clearTimeout(startupTimer);
    job?.abort.abort();
    await Promise.allSettled([job?.done, quick]);
  }

  /**
   * For 重建环境 (env-rebuild.ts): dpkg's verdict for any `names` (not only the list's) and whether this station installs,
   * with the sentence of why not.
   */
  async function inspect(names: string[]): Promise<{ support: Support; reason?: string; message?: string; rows: PackageRow[];
    error?: string }> {
    const { support: verdict, reason } = support();
    const read = platform === 'linux' && verdict !== 'unsupported' ? await query(names)
      : { rows: names.map(name => ({ name, installed: false })) };
    return { support: verdict, ...(reason ? { reason, message: sentence(reason) } : {}), ...read };
  }

  /**
   * For 重建环境: installs `names` as the page's 安装 does — the same job, the list gaining the names — and answers the
   * job once it has ended. Refused (HttpError 409) as the page is: a job running, or a station that does not install.
   * `signal` cancels that job — the one this call started, never another.
   */
  async function install(names: string[], signal?: AbortSignal): Promise<SystemPackagesJob> {
    if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
    if (quick || running()) throw busyRefusal();
    requireOk();
    const current = launch('install', names, 'page');
    // `signal` (the rebuild's cancel) stops this job only, as 取消 on the page would.
    const stop = () => current.abort.abort();
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    try { await current.done; } finally { signal?.removeEventListener('abort', stop); }
    return jobView(current);
  }

  /** `listener` runs whenever an apt job has ended, whatever its outcome (the engine's gate retries then). */
  const onSettled = (listener: () => void) => { settled.add(listener); };
  return { handle, view, act, inspect, install, startup, close, components, onSettled, get busy() { return running() || quick !== undefined; } };
}
