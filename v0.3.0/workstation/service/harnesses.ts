import { execFile } from 'node:child_process';
import { accessSync, constants, lstatSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { contains } from './config.ts';
import { record } from './http.ts';
import type { Harness } from './store.ts';

// Pi and Claude Code are ordinary user installs under the user prefix `$HOME/.local`: npm puts the package in
// `~/.local/lib/node_modules/<package>` and the command is `~/.local/bin/<pi|claude>` (the image's PATH includes
// it, so the pf daemon finds the same harness). Their configuration stays in the default `~/.pi/agent` and
// `~/.claude`. Settings → install/update checks and upgrades this one installation in place. Any other command at
// `~/.local/bin/<id>` (Claude's official installer links it to `~/.local/share/claude/versions/<v>`) belongs to
// whoever installed it: the workstation reports its version and never replaces it.
// Initialize and update both install the newest supported release npm has; there is no pinned install version.
const ids = ['pi', 'claude'] as const;
const labels = { pi: 'Pi', claude: 'Claude Code' } as const;
/**
 * The oldest supported release of each harness, within its major version (Pi 1.x, Claude Code 2.x): the adapters
 * are tested from Pi 1.4.0 on, and Claude Code 2.1.326 is the first that answers `get_context_usage`.
 */
export const minimumHarnessVersions = { pi: '1.4.0', claude: '2.1.326' } as const;
const fixedPath = '/usr/local/bin:/usr/bin:/bin';
const registry = 'https://registry.npmjs.org/';
const run = promisify(execFile);
const unavailable = 'Harness executable did not report a supported version.';
const installFailed = '安装失败，请重试。';
const checkFailed = (id: Harness) =>
  `无法从 npm 查询 ${labels[id]} 的最新受支持版本（不低于 ${minimumHarnessVersions[id]}），请检查主机网络后重试。`;
const tooOld = (id: Harness, version: string) => `已安装的 ${labels[id]} ${version} 低于最低支持版本 ${minimumHarnessVersions[id]}。`;
const updateFailed = 'Harness update failed. Check the installed version and retry.';

type Package = { name: string; binary: string };
const piPackage: Package = { name: '@earendil-works/pi-coding-agent', binary: 'dist/bundle/cli.js' };
function packageFor(id: Harness): Package | undefined {
  if (id === 'pi') return piPackage;
  // The workstation runtime is Linux/glibc. Use the native package directly so
  // the wrapper's postinstall script is unnecessary; it declares no command, so
  // the service links ~/.local/bin/claude itself.
  if (process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64')) {
    return { name: `@anthropic-ai/claude-code-linux-${process.arch}`, binary: 'claude' };
  }
}

/** The command link of a workstation (npm) installation, relative to ~/.local/bin. */
function linkTarget(pkg: Package): string {
  return join('..', 'lib', 'node_modules', pkg.name, pkg.binary);
}

function foreignInstall(id: Harness): string {
  return `~/.local/bin/${id} 不是主机安装的，请按原方式更新，或移走后由主机安装。`;
}

export type HarnessExecutable = (id: Harness) => string | undefined;
type UpdateResult = { updateStatus: 'up-to-date' | 'updated' | 'failed'; error?: string };
type Row = { id: Harness; state: 'missing' | 'installing' | 'ready' | 'failed'; version?: string; error?: string;
  updateStatus?: UpdateResult['updateStatus'] | 'updating' };
/** Installs `spec` globally under `prefix` (npm's `--global --prefix`), using `scratch` for npm's cache and config. */
type Installer = (spec: string, prefix: string, scratch: string, signal: AbortSignal) => Promise<void>;
type UpdateBlock = () => string | undefined;

/** A stable release of the harness's major version (Pi 1.x, Claude Code 2.x). */
function releaseVersion(id: Harness, version: unknown): version is string {
  return typeof version === 'string' && /^(1|2)\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/.test(version) &&
    version.startsWith(id === 'pi' ? '1.' : '2.');
}

function supportedVersion(id: Harness, version: unknown): version is string {
  return releaseVersion(id, version) && compareVersions(version, minimumHarnessVersions[id]) >= 0;
}

function compareVersions(a: string, b: string): number {
  const [, aMinor, aPatch] = a.split('.').map(Number);
  const [, bMinor, bPatch] = b.split('.').map(Number);
  return aMinor - bMinor || aPatch - bPatch;
}

async function latestVersion(id: Harness, pkg: Package, signal: AbortSignal, request: typeof fetch): Promise<string | undefined> {
  // Node's fetch keeps no HTTP cache, so every lookup reaches the registry (Node's RequestInit has no `cache` field).
  const response = await request(new URL(encodeURIComponent(pkg.name), registry), {
    headers: { accept: 'application/vnd.npm.install-v1+json' }, redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 4 * 1024 * 1024) {
      await reader.cancel();
      return;
    }
    chunks.push(value);
  }
  const metadata = record(JSON.parse(Buffer.concat(chunks, size).toString('utf8')));
  const versions = record(metadata?.versions);
  if (metadata?.name !== pkg.name || !versions) return;
  const latest = record(metadata['dist-tags'])?.latest;
  if (supportedVersion(id, latest) && Object.hasOwn(versions, latest)) return latest;
  return Object.keys(versions).filter(version => supportedVersion(id, version)).sort(compareVersions).at(-1);
}

function executableFile(candidate: string): string | undefined {
  try {
    const bin = realpathSync(candidate);
    if (!statSync(bin).isFile()) return;
    accessSync(bin, constants.X_OK);
    return bin;
  } catch { return; }
}

function systemExecutable(candidate: string): string | undefined {
  const bin = executableFile(candidate);
  if (!bin) return;
  // npm itself must come from a root-controlled tree.
  for (let path = bin; ; path = dirname(path)) {
    const { mode, uid } = lstatSync(path);
    if (uid !== 0 || (mode & 0o022)) return;
    if (path === '/') return bin;
  }
}

/** PF_STATION_PI / PF_STATION_CLAUDE name a harness the workstation does not manage (tests, development). */
function overrideOf(id: Harness): string | undefined {
  return (id === 'pi' ? process.env.PF_STATION_PI : process.env.PF_STATION_CLAUDE)?.trim() || undefined;
}

function overrideExecutable(override: string): string | undefined {
  if (override.includes('/')) return executableFile(resolve(override));
  for (const dir of (process.env.PATH ?? fixedPath).split(delimiter).filter(path => isAbsolute(path))) {
    const bin = executableFile(join(dir, override));
    if (bin) return bin;
  }
}

function toolPath(): string {
  return `${dirname(realpathSync(process.execPath))}:${fixedPath}`;
}

async function installWithNpm(spec: string, prefix: string, scratch: string, signal: AbortSignal) {
  if (!process.getuid?.()) throw new Error('Harness installation requires a non-root workstation user.');
  const npm = ['/usr/local/bin/npm', '/usr/bin/npm'].map(systemExecutable).find(Boolean);
  if (!npm) throw new Error('Harness installation requires the workstation npm executable.');
  await run(process.execPath, [npm, 'install', '--global', '--prefix', prefix, '--cache', join(scratch, 'cache'),
    `--registry=${registry}`, `--userconfig=${join(scratch, 'user.npmrc')}`,
    `--globalconfig=${join(scratch, 'global.npmrc')}`,
    '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--omit=dev', '--fetch-retries=1', spec], {
    cwd: scratch, env: cleanEnv(scratch), signal, timeout: 180_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
  });
}

function cleanEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: toolPath(), HOME: home, TMPDIR: home, LC_ALL: 'C.UTF-8', PI_OFFLINE: '1', PI_TELEMETRY: '0',
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
}

async function probe(id: Harness, bin: string, home: string, signal?: AbortSignal): Promise<string | undefined> {
  const reply = await run(bin, id === 'pi' ? ['--offline', '--version'] : ['--version'], {
    cwd: '/', env: cleanEnv(home), signal, timeout: 5000, maxBuffer: 4096, killSignal: 'SIGKILL',
  }).catch(() => undefined);
  const version = /^(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/.exec(reply?.stdout.trim() ?? '')?.[1];
  // A release older than the minimum is reported as such; anything else is no harness.
  return releaseVersion(id, version) ? version : undefined;
}

export function createHarnesses({ workspace }: { workspace: string },
  install: Installer = installWithNpm, request: typeof fetch = fetch, home = homedir()) {
  const prefix = join(home, '.local');
  const jobs = new Map<Harness, { pending: Promise<void>; previousVersion?: string }>();
  const probes = new Map<string, Promise<string | undefined>>();
  const failures = new Map<Harness, string>();
  const updates = new Map<Harness, UpdateResult>();
  const abort = new AbortController();
  const settled = new Set<() => void>();
  const command = (id: Harness) => join(prefix, 'bin', id);
  // Session tools write inside the workspace; the harness they run must live outside it.
  const separate = () => isAbsolute(home) && !contains(workspace, prefix) && !contains(prefix, workspace);

  const executable: HarnessExecutable = id => {
    const override = overrideOf(id);
    if (override) return overrideExecutable(override);
    const bin = executableFile(command(id));
    return bin && separate() && !contains(workspace, bin) ? bin : undefined;
  };

  /** Changes whenever the executable is replaced, even in place: an update keeps the path but not the inode. */
  function revision(id: Harness): string | undefined {
    const bin = executable(id);
    if (!bin) return;
    try {
      const info = statSync(bin, { bigint: true });
      return `${bin}\0${info.ino}\0${info.mtimeNs}\0${info.ctimeNs}`;
    } catch { return; }
  }

  function inspect(id: Harness, bin: string) {
    const key = `${id}:${revision(id) ?? bin}`;
    let pending = probes.get(key);
    if (!pending) {
      // The probe needs neither account state nor access to the real HOME.
      pending = probe(id, bin, '/dev/null', abort.signal).finally(() => probes.delete(key));
      probes.set(key, pending);
    }
    return pending;
  }

  async function detected(id: Harness): Promise<Row> {
    const bin = executable(id);
    const version = bin ? await inspect(id, bin) : undefined;
    if (supportedVersion(id, version)) return { id, state: 'ready', version };
    const present = bin || overrideOf(id) || lstatSync(command(id), { throwIfNoEntry: false });
    const error = failures.get(id) ?? (version ? tooOld(id, version) : present ? unavailable : undefined);
    return error ? { id, state: 'failed', error } : { id, state: 'missing' };
  }

  function installing(id: Harness): Row | undefined {
    const job = jobs.get(id);
    if (!job) return;
    return job.previousVersion
      ? { id, state: 'installing', version: job.previousVersion, updateStatus: 'updating' }
      : { id, state: 'installing' };
  }

  async function status(id: Harness): Promise<Row> {
    const active = installing(id);
    if (active) return active;
    const row = await detected(id);
    return installing(id) ?? { ...row, ...updates.get(id) };
  }

  /** Points ~/.local/bin/<id> at the package's command (atomically; npm already does this for Pi). */
  function link(id: Harness, pkg: Package) {
    const target = linkTarget(pkg);
    const path = command(id);
    try { if (readlinkSync(path) === target) return; } catch { /* missing or not a link */ }
    const next = `${path}.${process.pid}-${Date.now()}`;
    try {
      symlinkSync(target, next);
      renameSync(next, path);
    } finally { rmSync(next, { force: true }); }
  }

  async function installVersion(id: Harness, pkg: Package, version: string) {
    let scratch: string | undefined;
    try {
      if (!separate()) throw new Error('The harness prefix must lie outside the workspace.');
      await mkdir(join(prefix, 'bin'), { recursive: true, mode: 0o755 });
      scratch = await mkdtemp(join(tmpdir(), 'pf-harness-'));
      await install(`${pkg.name}@${version}`, prefix, scratch, abort.signal);
      abort.signal.throwIfAborted();
      link(id, pkg);
      const bin = executable(id);
      if (!bin || await probe(id, bin, scratch, abort.signal) !== version) throw new Error('The installed harness reports another version.');
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Something at ~/.local/bin/<id> other than the link npm or this workstation makes there. */
  function foreign(id: Harness): boolean {
    const path = command(id);
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })) return false;
      const pkg = packageFor(id);
      return !pkg || readlinkSync(path) !== linkTarget(pkg);
    } catch { return true; }
  }

  function unmanaged(id: Harness) {
    if (overrideOf(id)) return `This harness is set by ${id === 'pi' ? 'PF_STATION_PI' : 'PF_STATION_CLAUDE'}; manage it outside the workstation.`;
    if (foreign(id)) return foreignInstall(id);
  }

  /** The newest supported release on npm, which both the first install and an update take; undefined when npm cannot tell. */
  function newestVersion(id: Harness, pkg: Package) {
    return latestVersion(id, pkg, abort.signal, request).catch(() => undefined);
  }

  async function performInstall(id: Harness) {
    const pkg = packageFor(id);
    if (!pkg) {
      failures.set(id, `此平台不支持安装 ${labels[id]}。`);
      return;
    }
    // No fallback: without an answer from npm nothing is installed.
    const version = await newestVersion(id, pkg);
    if (!version) {
      failures.set(id, checkFailed(id));
      return;
    }
    await installVersion(id, pkg, version).catch(() => failures.set(id, installFailed));
  }

  function startJob(id: Harness, task: Promise<void>, previousVersion?: string) {
    jobs.set(id, { pending: task.finally(() => {
      jobs.delete(id);
      for (const listener of settled) listener();
    }), previousVersion });
  }

  async function initialize(id: Harness, authorize: () => void): Promise<void> {
    if (jobs.has(id)) return;
    const current = await detected(id);
    authorize();
    if (current.state === 'ready' || jobs.has(id)) return;
    const refused = unmanaged(id);
    if (refused) {
      failures.set(id, refused);
      return;
    }
    failures.delete(id);
    updates.delete(id);
    startJob(id, performInstall(id));
  }

  function failUpdate(id: Harness, error: string) {
    updates.set(id, { updateStatus: 'failed', error });
  }

  async function performUpdate(id: Harness, pkg: Package, previousVersion: string, checkSessions: UpdateBlock) {
    const version = await newestVersion(id, pkg);
    if (!version) return failUpdate(id, checkFailed(id));
    if (compareVersions(version, previousVersion) <= 0) {
      updates.set(id, { updateStatus: 'up-to-date' });
      return;
    }
    // The installation is replaced in place, so the session guard runs before npm touches it.
    const blocked = checkSessions();
    if (blocked) return failUpdate(id, blocked);
    try {
      await installVersion(id, pkg, version);
      updates.set(id, { updateStatus: 'updated' });
    } catch {
      failUpdate(id, updateFailed);
    }
  }

  async function update(id: Harness, authorize: () => void, checkSessions: UpdateBlock): Promise<void> {
    if (jobs.has(id)) return;
    const current = await detected(id);
    authorize();
    if (jobs.has(id)) return;
    const refused = unmanaged(id);
    if (refused) return failUpdate(id, refused);
    const pkg = packageFor(id);
    if (!pkg) return failUpdate(id, 'Harness updates are unavailable on this platform.');
    if (current.state !== 'ready' || !current.version) return failUpdate(id, 'Initialize a working harness before updating.');
    startJob(id, performUpdate(id, pkg, current.version, checkSessions), current.version);
  }

  async function snapshot() { return { harnesses: await Promise.all(ids.map(status)) }; }
  async function close() {
    abort.abort();
    const pendingJobs = [...jobs.values()].map(job => job.pending);
    await Promise.allSettled([...pendingJobs, ...probes.values()]);
  }
  /** `listener` runs when an install or update has ended, whatever its outcome. */
  const onSettled = (listener: () => void) => { settled.add(listener); };
  return { executable, revision, initialize, update, snapshot, close, onSettled, get busy() { return jobs.size > 0; } };
}
