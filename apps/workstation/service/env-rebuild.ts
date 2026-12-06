import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { cp, mkdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { cliLinks } from './container-engine-install.ts';
import { readDeclaration, readSnapshot, snapshotFile } from './env-declaration.ts';
import type { DeclaredImage, HarnessId, Snapshot } from './env-declaration.ts';
import type { DeclaredTool, HostEnvJob } from './host-env.ts';
import type { HealthRunView } from './host-health.ts';
import { HttpError, json, readJson, record } from './http.ts';
import type { Data } from './http.ts';
import { bundledSkillNames, skillTargets } from './session-skills.ts';
import type { PackageRow, SystemPackagesJob } from './system-packages.ts';
import { messageOf, passEnv, proxyKeys, reapRecorded, redactedTail, runFile, runLong, seconds, urlCredentials } from './tool-install.ts';
import type { RouteHandler } from './workspace-index.ts';

// 重建环境 (polyforge#319): one workspace's environment rebuilt from what its repositories declare
// (env-declaration.ts: `.polyforge/environment.json`, and the toolchains of the root `.mise.toml`), on a fresh host and
// after an import alike. GET /api/host/rebuild?workspace=<path> lists, for a registered workspace, the project repos
// AIHub names that `<ws>/.repo/` lacks (cloned with the host's git credentials), then every entry each repository under
// `.repo/` declares, each judged against this host: 已有 (skipped), 要装, 版本不同, or 不能自动 with why (a carried image,
// a Claude plugin, a host that does not install system packages, a container engine that is off), with the version the
// old host had beside it when an import left its snapshot (`<ws>/v02-import/*/environment-snapshot.json`, the newest).
// Listing runs no declared command: a `setup` entry's check runs only in the rebuild, and only when ticked.
// POST {action:'run', workspace, plan, skip} rebuilds what is not skipped, one entry at a time, in this order: clone →
// system packages → toolchains → setup → images → harnesses → skills → Pi packages → health check (setup comes before the
// images: a declared buildx builder or compose plugin is what a build needs). `plan` is the list's digest the page
// showed: a list that changed since (a repository pulled, a setup command edited) is refused, 409 `plan-changed`, so
// nothing runs that the owner has not seen. Entries found only by this run's clones are not run; the page lists them
// for the next one. One rebuild per host at a time; every step reuses the module that owns it — 系统软件包
// (system-packages.ts, whose list gains the names, so 主机启动后自动重装 covers them), 开发环境 (host-env.ts, `mise
// install`, the global default untouched), Harness (harnesses.ts), 健康检查 (host-health.ts) — and is refused as that
// page refuses (one of its own jobs running). The rest is this module's: git clone, docker pull/tag/build through the
// host's docker CLI (Kiri), skills copied to `~/.claude/skills/<name>` and `~/.pi/agent/skills/<name>`, `pi install`,
// and the setup commands, `sh -c` in the repository as the station user. Each of those runs with a fixed environment
// (no service secret), in its own process group, its pid in <state>/rebuild/rebuild.pid (a station killed meanwhile
// leaves it for the next one to stop); POST {action:'cancel'} stops the running command and the rest. A rebuild is
// idempotent: what is there is skipped, so a cancelled or killed one is just started again.
// GET/POST /api/host/rebuild: a host login cookie (a step agent never holds one, so it cannot reach this route), an
// explicit Origin for the POST, admitted as a write. Nothing here runs on a step agent's ask.

export const hostRebuildRoute = '/api/host/rebuild';
const pidName = 'rebuild.pid';
const maxLogLines = 2000;
const maxLineChars = 500;
const maxRepos = 64;
const clonePending = '.pf-clone-';
/** A skill copy `installSkill` had not renamed into place yet: `.<name>.pf-rebuild-<uuid>` beside the skill. */
const skillPending = /^\.[a-z0-9-]+\.pf-rebuild-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const repoName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export type RebuildTimeouts = { cloneMs: number; dockerMs: number; inspectMs: number; checkMs: number; runMs: number; piMs: number };
const defaultTimeouts: RebuildTimeouts = {
  cloneMs: 30 * 60_000, dockerMs: 60 * 60_000, inspectMs: 30_000, checkMs: 2 * 60_000, runMs: 60 * 60_000, piMs: 10 * 60_000,
};

export type RebuildGroup = 'clone' | 'packages' | 'tools' | 'setup' | 'images' | 'harnesses' | 'skills' | 'pi' | 'manual';
/** 已有，跳过 / 要装 / 版本不同 / 不能自动 / 执行时检查 (a setup entry). */
export type ItemState = 'present' | 'missing' | 'different' | 'manual' | 'check';
export type RebuildItem = {
  id: string; group: RebuildGroup; label: string; state: ItemState;
  /** The repositories that declare it (a clone: the one it makes). */
  repos: string[];
  /** Why it cannot run, what differs, or what is there. */
  detail?: string;
  /** What runs, verbatim (a setup's check and run, a build, a pull, a clone). */
  command?: string;
  /** The old host's version, from the import's snapshot. */
  old?: string;
};
export type RebuildRepo = { name: string; declared: boolean; tools: boolean; error?: string };
export type RebuildResult = { id: string; label: string; group: RebuildGroup;
  state: 'pending' | 'running' | 'done' | 'skipped' | 'failed' | 'cancelled'; message?: string };
export type RebuildJob = {
  id: string; workspace: string; state: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: string; elapsedMs: number;
  results: RebuildResult[]; log: string[]; health?: HealthRunView; healthError?: string;
  /** Repositories this run cloned: their own declarations are listed for the next run. */
  cloned: string[];
};
export type RebuildView = {
  workspace: string; repos: RebuildRepo[]; items: RebuildItem[]; credentials: { name: string; purpose: string; repos: string[] }[];
  /** The list's digest: POST run names it, and a list that changed since is refused. */
  plan: string;
  projectsError?: string;
  snapshot?: { package: string; takenAt?: string };
  job?: RebuildJob;
};

export type RebuildOptions = {
  state: string;
  home?: string;
  /** Where the proxy variables come from. */
  env?: NodeJS.ProcessEnv;
  /** The registered, enabled workspaces. */
  workspaces: () => readonly string[] | undefined;
  /** The repos of the AIHub projects `workspace` is bound to (name, url), or why they cannot be read. */
  projectRepos: (workspace: string) => Promise<{ repos: { name: string; url: string }[]; error?: string }>;
  systemPackages: {
    inspect(names: string[]): Promise<{ support: string; message?: string; rows: PackageRow[]; error?: string }>;
    install(names: string[], signal?: AbortSignal): Promise<SystemPackagesJob>;
  };
  hostEnv: {
    declared(dir: string): Promise<{ tools: DeclaredTool[] } | { error: string }>;
    installOnly(tool: string, version: string, signal?: AbortSignal): Promise<HostEnvJob>;
  };
  harnesses: {
    ready(id: HarnessId): Promise<boolean>;
    ensure(id: HarnessId, signal?: AbortSignal): Promise<{ state: string; version?: string; error?: string }>;
    executable(id: HarnessId): string | undefined;
  };
  health: { checked(): Promise<HealthRunView> };
  bin?: { git: string; docker: string; sh: string };
  timeouts?: Partial<RebuildTimeouts>;
};

/** A run, with the list it was started from: that list is what the page sees while it runs (nothing is looked at anew). */
type Job = Omit<RebuildJob, 'elapsedMs'> & { started: number; ended?: number; abort: AbortController; done: Promise<void>;
  listed: Omit<RebuildView, 'job'> };
/** An item with what the run needs beyond the page's fields. */
type Planned = RebuildItem & { run?: Runner };
type Runner = { kind: 'clone'; url: string; dir: string } | { kind: 'package'; name: string } | { kind: 'tool'; tool: string; version: string }
  | { kind: 'setup'; dir: string; check: string; script: string } | { kind: 'image'; image: DeclaredImage; dir: string }
  | { kind: 'harness'; harness: HarnessId } | { kind: 'skill'; name: string; source: string } | { kind: 'pi'; spec: string };

const groupOrder: RebuildGroup[] = ['clone', 'packages', 'tools', 'setup', 'images', 'harnesses', 'skills', 'pi', 'manual'];
const harnessLabels: Record<HarnessId, string> = { pi: 'Pi', claude: 'Claude Code' };

/** A directory tree's digest: relative paths, modes, link targets and bytes; undefined when it is not a directory. */
export function treeDigest(dir: string): string | undefined {
  try { if (!lstatSync(dir).isDirectory()) return; } catch { return; }
  const hash = createHash('sha256');
  const walk = (at: string) => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      const info = lstatSync(path);
      const rel = relative(dir, path);
      if (info.isSymbolicLink()) hash.update(`l\0${rel}\0${readlinkSync(path)}\0`);
      else if (info.isDirectory()) { hash.update(`d\0${rel}\0`); walk(path); }
      else if (info.isFile()) hash.update(`f\0${rel}\0${info.mode & 0o111 ? 'x' : '-'}\0`).update(readFileSync(path)).update('\0');
    }
  };
  walk(dir);
  return hash.digest('hex');
}

/** The newest import snapshot of `workspace`: `<ws>/v02-import/<package>/environment-snapshot.json`. */
function newestSnapshot(workspace: string): { package: string; snapshot: Snapshot } | undefined {
  let best: { package: string; snapshot: Snapshot; at: number } | undefined;
  let names: string[];
  try { names = readdirSync(join(workspace, 'v02-import')); } catch { return; }
  for (const name of names) {
    if (!/^[0-9a-f]{8}$/.test(name)) continue;
    const path = join(workspace, 'v02-import', name, snapshotFile);
    let at: number;
    try { at = statSync(path).mtimeMs; } catch { continue; }
    const snapshot = readSnapshot(path);
    if (snapshot && (!best || at > best.at)) best = { package: name, snapshot, at };
  }
  return best && { package: best.package, snapshot: best.snapshot };
}

/** A url as the page and the log show it: a user:password (or token) in it masked. */
const shownUrl = (url: string) => url.replace(urlCredentials[0], urlCredentials[1]);

/** The `ssh -T` that shows a git-over-ssh url's server and asks to confirm its host key; undefined for another url. */
function sshCheck(url: string): { host: string; command: string } | undefined {
  const scp = /^(?:([^@/\s]+)@)?([^:/\s]+):(?!\/\/)/.exec(url);
  const ssh = /^ssh:\/\/(?:([^@/\s]+)@)?([^:/\s]+)(?::(\d+))?\//.exec(url);
  const [, user, host, port] = ssh ?? (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? [...scp, undefined] : []);
  if (!host) return;
  return { host, command: `ssh -T ${port ? `-p ${port} ` : ''}${user ? `${user}@` : ''}${host}` };
}

const quote = (value: string) => /^[A-Za-z0-9_./:@=+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

export function createEnvRebuild({ state, home = homedir(), env: baseEnv = process.env, workspaces, projectRepos, systemPackages,
  hostEnv, harnesses, health, bin = { git: '/usr/bin/git', docker: cliLinks(home).docker, sh: '/bin/sh' },
  timeouts: overrides = {} }: RebuildOptions) {
  const timeouts = { ...defaultTimeouts, ...overrides };
  const dir = join(state, 'rebuild');
  const pidFile = join(dir, pidName);
  const closing = new AbortController();
  let job: Job | undefined;
  const now = () => performance.now();
  /** `text` with the home directory shown as `~`. */
  const tilde = (text: string) => home.length > 1 ? text.replaceAll(home, '~') : text;

  // A station that died during a rebuild left its clone, build or setup command running: stop it.
  const reaped = reapRecorded(pidFile);
  if (reaped) console.warn(`[rebuild] 已结束上一个主机进程留下的重建命令（pid ${reaped}）。`);

  /** The environment of every command this module runs: fixed, the proxy, mise's shims and ~/.local/bin first. */
  function commandEnv(): NodeJS.ProcessEnv {
    return passEnv({
      HOME: home, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'dumb', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: 'ssh -o BatchMode=yes', DEBIAN_FRONTEND: 'noninteractive',
      PATH: [join(home, '.local', 'share', 'mise', 'shims'), join(home, '.local', 'bin'), '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
    }, baseEnv, [...proxyKeys, 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'TMPDIR']);
  }

  function workspaceOf(value: unknown): string {
    const list = workspaces();
    if (!list) throw new HttpError(503, '工作空间登记读不出来，请稍后再试。');
    if (typeof value !== 'string' || !list.includes(value)) throw new HttpError(404, '没有这个工作空间，或它已停用。', { code: 'unknown-workspace' });
    return value;
  }

  /** `.repo/<name>` directories of `workspace` (not links), by name. */
  function repoDirs(workspace: string): string[] {
    try {
      return readdirSync(join(workspace, '.repo'), { withFileTypes: true })
        .filter(entry => entry.isDirectory() && repoName.test(entry.name)).map(entry => entry.name).sort().slice(0, maxRepos);
    } catch { return []; }
  }

  async function short(file: string, args: string[], timeoutMs = timeouts.inspectMs) {
    return runFile(file, args, { timeoutMs, env: commandEnv(), signal: closing.signal, maxBuffer: 4 * 1024 * 1024 });
  }

  /** Whether the container engine answers: undefined when it does, else the sentence of why the images cannot run. */
  async function engine(): Promise<string | undefined> {
    const ran = await short(bin.docker, ['version', '--format', '{{.Server.Version}}']);
    if (ran.code === 0 && ran.stdout.trim()) return;
    return ran.error && /ENOENT/.test(ran.error) ? '主机上没有 docker 命令：先在 设置 › 开发环境 › 容器引擎 打开容器引擎。'
      : '容器引擎没有运行：先在 设置 › 开发环境 › 容器引擎 打开它。';
  }

  /** An image's ID and repo digests, or undefined when there is none by that name. */
  async function imageFacts(ref: string): Promise<{ id: string; digests: string[] } | undefined> {
    const ran = await short(bin.docker, ['image', 'inspect', '--format', '{{.Id}} {{json .RepoDigests}}', ref]);
    if (ran.code !== 0) return;
    const [id, rest] = [ran.stdout.trim().split(' ')[0], ran.stdout.trim().slice(ran.stdout.trim().indexOf(' ') + 1)];
    let digests: string[] = [];
    try { const parsed: unknown = JSON.parse(rest); if (Array.isArray(parsed)) digests = parsed.filter((item): item is string => typeof item === 'string'); }
    catch { /* none */ }
    return id ? { id, digests } : undefined;
  }

  /** The list for `workspace`, with what the run needs. */
  async function plan(workspace: string): Promise<{ view: Omit<RebuildView, 'job'>; items: Planned[] }> {
    const items: Planned[] = [];
    const byId = new Map<string, Planned>();
    const add = (item: Planned, repo: string) => {
      const known = byId.get(item.id);
      if (known) {
        if (!known.repos.includes(repo)) known.repos.push(repo);
        return;
      }
      byId.set(item.id, item);
      items.push(item);
    };
    const found = newestSnapshot(workspace);
    const snapshot = found?.snapshot;
    const present = repoDirs(workspace);

    // Clone: the project repos AIHub names that .repo/ lacks; one there with another remote is the owner's to fix.
    const listed = await projectRepos(workspace);
    for (const repo of listed.repos) {
      if (!repoName.test(repo.name) || !repo.url || /[\s\0]/.test(repo.url)) continue;
      const target = join(workspace, '.repo', repo.name);
      const command = `git clone ${quote(shownUrl(repo.url))} ${quote(join('.repo', repo.name))}`;
      const base = { id: `clone:${repo.name}`, group: 'clone' as const, label: `克隆 ${repo.name}`, repos: [repo.name], command };
      let exists = false;
      try { exists = lstatSync(target) !== undefined; } catch { /* absent */ }
      if (!exists) { add({ ...base, state: 'missing', detail: shownUrl(repo.url), run: { kind: 'clone', url: repo.url, dir: target } }, repo.name); continue; }
      const remote = await short(bin.git, ['-C', target, 'remote', 'get-url', 'origin']);
      const url = remote.stdout.trim();
      add(remote.code === 0 && url === repo.url ? { ...base, state: 'present', detail: shownUrl(url) }
        : { ...base, state: 'manual', detail: remote.code === 0
          ? `.repo/${repo.name} 已存在，但它的 origin 是 ${shownUrl(url)}，项目登记的是 ${shownUrl(repo.url)}。请自己核对后改名或删除。`
          : `.repo/${repo.name} 已存在，但不是带 origin 的 git 仓库。请自己核对后改名或删除。` }, repo.name);
    }

    const repos: RebuildRepo[] = [];
    const credentials: RebuildView['credentials'] = [];
    const packageNames: { name: string; repo: string }[] = [];
    const images: { image: DeclaredImage; repo: string; dir: string }[] = [];
    const harnessIds: { id: HarnessId; repo: string }[] = [];
    for (const name of present) {
      const repoDir = join(workspace, '.repo', name);
      const read = readDeclaration(repoDir);
      const tools = await hostEnv.declared(repoDir);
      const errors = [read && 'error' in read ? read.error : undefined, 'error' in tools ? tools.error : undefined].filter(Boolean);
      repos.push({ name, declared: Boolean(read && 'declaration' in read), tools: 'tools' in tools && tools.tools.length > 0,
        ...(errors.length ? { error: errors.join(' ') } : {}) });
      if ('tools' in tools) for (const tool of tools.tools) {
        const old = snapshot?.tools[tool.tool]?.join('、');
        add({ id: `tool:${tool.tool}@${tool.requested}`, group: 'tools', label: `${tool.tool} ${tool.requested}`, repos: [name],
          state: tool.installed ? 'present' : 'missing', ...(tool.installed && tool.version !== tool.requested ? { detail: `已装 ${tool.version}` } : {}),
          ...(old ? { old } : {}), command: `mise install ${tool.tool}@${tool.requested}`,
          run: { kind: 'tool', tool: tool.tool, version: tool.requested } }, name);
      }
      if (!read || 'error' in read) continue;
      const declared = read.declaration;
      for (const pkg of declared.systemPackages) packageNames.push({ name: pkg, repo: name });
      for (const image of declared.images) images.push({ image, repo: name, dir: repoDir });
      for (const id of declared.harnesses) harnessIds.push({ id, repo: name });
      for (const step of declared.setup) {
        add({ id: `setup:${name}/${step.id}`, group: 'setup', label: step.label, repos: [name], state: 'check',
          detail: '执行时先跑检查命令，检查通过就跳过。', command: `# 检查\n${step.check}\n# 执行\n${step.run}`,
          run: { kind: 'setup', dir: repoDir, check: step.check, script: step.run } }, name);
      }
      for (const skill of declared.skills) {
        const source = join(repoDir, skill.path);
        const base = { id: `skill:${skill.name}`, group: 'skills' as const, label: `skill ${skill.name}`, repos: [name] };
        if (bundledSkillNames.includes(skill.name)) {
          add({ ...base, state: 'manual', detail: `与主机自带的 skill 同名（${skill.name}），不会覆盖。` }, name);
          continue;
        }
        // A file or directory that cannot be read (its mode, its size) makes the entry the owner's, with why.
        const unread = (shown: string, error: unknown) =>
          add({ ...base, state: 'manual', detail: `读不了${shown}：${tilde(messageOf(error))}` }, name);
        let digest: string | undefined;
        try { digest = treeDigest(source); } catch (error) { unread(`仓库里的 ${skill.path}`, error); continue; }
        if (!digest) {
          add({ ...base, state: 'manual', detail: `仓库里没有目录 ${skill.path}。` }, name);
        } else {
          const there: (string | undefined)[] = [];
          let target = '';
          try { for (target of skillTargets(home, skill.name)) there.push(treeDigest(target)); }
          catch (error) { unread(` ${tilde(target)}`, error); continue; }
          add({ ...base, state: there.every(item => item === digest) ? 'present' : there.every(item => item === undefined) ? 'missing' : 'different',
            command: `复制 ${skill.path} 到 ~/.claude/skills/${skill.name} 和 ~/.pi/agent/skills/${skill.name}`,
            run: { kind: 'skill', name: skill.name, source } }, name);
        }
      }
      for (const spec of declared.piPackages) {
        let listedPackages: unknown[] = [];
        try {
          const settings = record(JSON.parse(readFileSync(join(home, '.pi', 'agent', 'settings.json'), 'utf8')));
          if (Array.isArray(settings?.packages)) listedPackages = settings.packages;
        } catch { /* none yet */ }
        const has = listedPackages.some(item => item === spec || record(item)?.source === spec);
        add({ id: `pi:${spec}`, group: 'pi', label: `Pi 包 ${spec.slice(4)}`, repos: [name], state: has ? 'present' : 'missing',
          command: `pi install ${spec}`, run: { kind: 'pi', spec } }, name);
      }
      for (const plugin of declared.claudePlugins) {
        add({ id: `plugin:${plugin.name}@${plugin.marketplace}`, group: 'manual', label: `Claude 插件 ${plugin.name}`, repos: [name],
          state: 'manual', detail: `在 Claude Code 里用 /plugin 安装（插件市场 ${plugin.marketplace}）。` }, name);
      }
      for (const credential of declared.credentials) {
        const known = credentials.find(item => item.name === credential.name);
        if (known) { if (!known.repos.includes(name)) known.repos.push(name); }
        else credentials.push({ ...credential, repos: [name] });
      }
    }

    if (packageNames.length) {
      const names = [...new Set(packageNames.map(item => item.name))];
      const asked = await systemPackages.inspect(names);
      for (const { name: pkg, repo } of packageNames) {
        const row = asked.rows.find(item => item.name === pkg);
        const old = snapshot?.systemPackages[pkg];
        const base = { id: `package:${pkg}`, group: 'packages' as const, label: pkg, repos: [repo], ...(old ? { old } : {}),
          command: `apt-get install ${pkg}` };
        add(row?.installed ? { ...base, state: 'present', ...(row.version ? { detail: row.version } : {}) }
          : asked.support !== 'ok' ? { ...base, state: 'manual', detail: asked.message ?? '此主机不能安装系统软件包。' }
          : asked.error ? { ...base, state: 'manual', detail: asked.error }
          : { ...base, state: 'missing', run: { kind: 'package', name: pkg } }, repo);
      }
    }

    if (images.length) {
      const down = await engine();
      for (const { image, repo, dir: repoDir } of images) {
        const old = snapshot?.images.find(item => item.ref === image.ref)?.id;
        const base = { id: `image:${image.ref}`, group: 'images' as const, label: image.ref, repos: [repo], ...(old ? { old } : {}),
          command: 'pull' in image ? `docker pull ${image.pull} && docker tag ${image.pull} ${image.ref}`
            : 'build' in image ? `docker build -t ${image.ref} -f ${image.build.file} ${image.build.context}` : undefined };
        if (down) { add({ ...base, state: 'manual', detail: down }, repo); continue; }
        const facts = await imageFacts(image.ref);
        if ('carry' in image) {
          add({ ...base, state: facts?.id === image.id ? 'present' : 'manual', detail: facts?.id === image.id ? image.purpose
            : `需从旧主机搬：这个镜像按 ID（${image.id.slice(7, 19)}）钉死，重新构建得不到同一个 ID。用 docker save / docker load 原样搬过来。` }, repo);
          continue;
        }
        const run: Runner = { kind: 'image', image, dir: repoDir };
        if (!facts) { add({ ...base, state: 'missing', detail: image.purpose, run }, repo); continue; }
        if ('build' in image) { add({ ...base, state: 'present', detail: image.purpose }, repo); continue; }
        const digest = image.pull.slice(image.pull.indexOf('@'));
        add({ ...base, ...(facts.digests.some(item => item.endsWith(digest)) ? { state: 'present', detail: image.purpose }
          : { state: 'different', detail: `已有 ${image.ref}，但不是声明的 ${digest.slice(1, 20)}…，会重新拉取并改指这个标签。`, run }) }, repo);
      }
    }

    for (const { id, repo } of harnessIds) {
      const old = snapshot?.harnesses[id];
      add({ id: `harness:${id}`, group: 'harnesses', label: harnessLabels[id], repos: [repo], ...(old ? { old } : {}),
        state: await harnesses.ready(id) ? 'present' : 'missing', run: { kind: 'harness', harness: id } }, repo);
    }

    items.sort((a, b) => groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group));
    const digest = createHash('sha256').update(JSON.stringify(items.map(item => [item.id, item.label, item.command ?? '']))).digest('hex');
    const view = { workspace, repos, items: items.map(({ run: _run, ...item }) => item), credentials, plan: digest,
      ...(listed.error ? { projectsError: listed.error } : {}),
      ...(found ? { snapshot: { package: found.package, ...(snapshot?.takenAt ? { takenAt: snapshot.takenAt } : {}) } } : {}) };
    return { view, items };
  }

  function jobView(current: Job): RebuildJob {
    return { id: current.id, workspace: current.workspace, state: current.state, startedAt: current.startedAt,
      elapsedMs: Math.round((current.ended ?? now()) - current.started), results: current.results.map(item => ({ ...item })),
      log: [...current.log], cloned: [...current.cloned], ...(current.health ? { health: current.health } : {}),
      ...(current.healthError ? { healthError: current.healthError } : {}) };
  }

  function log(current: Job, text: string) {
    for (const raw of text.replace(/\r(?!\n)/g, '\n').split('\n')) {
      let line = stripVTControlCharacters(raw).trimEnd().replace(urlCredentials[0], urlCredentials[1]);
      line = tilde(line);
      if (!line) continue;
      current.log.push(line.length > maxLineChars ? `${line.slice(0, maxLineChars)}…` : line);
    }
    if (current.log.length > maxLogLines) current.log.splice(0, current.log.length - maxLogLines);
  }

  /** Runs one long command for `current`, its output in the log; a non-zero exit throws `what` with the output's end. */
  async function command(current: Job, file: string, args: string[], { cwd, timeoutMs, what }: { cwd?: string; timeoutMs: number; what: string }) {
    log(current, `$ ${[file.split('/').at(-1), ...args.map(quote)].join(' ')}`);
    const signal = AbortSignal.any([current.abort.signal, closing.signal]);
    let consumed = 0;
    const ended = await runLong(file, args, { env: commandEnv(), signal, timeoutMs, maxOutput: 16 * 1024 * 1024, pidFile, cwd,
      pidFileError: '[rebuild] 无法记录重建命令的进程', onOutput: (_stdout, output) => {
        log(current, output.slice(consumed));
        consumed = output.length;
      } });
    signal.throwIfAborted();
    if (ended.code === 0) return ended;
    const tail = redactedTail(ended.output, [urlCredentials]).split('\n').filter(Boolean).at(-1)?.slice(0, 240);
    throw new Error(ended.timedOut ? `${what}超过 ${seconds(timeoutMs)}没有完成，已中止。`
      : `${what}失败（退出码 ${ended.code ?? '无'}）${tail ? `：${tail}` : '。'}`);
  }

  async function installSkill(name: string, source: string) {
    for (const target of skillTargets(home, name)) {
      const parent = join(target, '..');
      await mkdir(parent, { recursive: true });
      const pending = join(parent, `.${name}.pf-rebuild-${randomUUID()}`);
      try {
        await cp(source, pending, { recursive: true, verbatimSymlinks: true });
        await rm(target, { recursive: true, force: true });
        await rename(pending, target);
      } finally { await rm(pending, { recursive: true, force: true }); }
    }
  }

  /** Runs one item; its message, or throws why it failed. */
  async function perform(current: Job, item: Planned): Promise<string | undefined> {
    const run = item.run!;
    switch (run.kind) {
      case 'clone': {
        // Into a hidden sibling first, renamed into place once complete: a station killed mid-clone leaves no half
        // repository under the real name (the next run removes the sibling).
        const parent = join(run.dir, '..');
        await mkdir(parent, { recursive: true });
        const pending = join(parent, `.${item.repos[0]}${clonePending}${randomUUID()}`);
        const from = current.log.length;
        try {
          await command(current, bin.git, ['clone', '--', run.url, pending], { timeoutMs: timeouts.cloneMs, what: `克隆 ${item.repos[0]} ` });
          await rename(pending, run.dir);
        } catch (error) {
          await rm(pending, { recursive: true, force: true });
          // This clone's own output only (the log also holds the entries before it).
          const text = current.log.slice(Math.max(from, current.log.length - 40)).join('\n');
          // A server this host has never seen (no known_hosts entry; ssh runs in batch mode, so it cannot ask): not a
          // missing credential. Its key is the owner's to confirm — accepting it unasked would change who is trusted.
          if (/Host key verification failed/i.test(text)) {
            const check = sshCheck(run.url);
            throw new Error(check
              ? `克隆 ${item.repos[0]} 失败：主机还不认识 ${check.host} 的主机密钥。请先在终端执行一次 ${check.command}，核对并确认密钥后重试。`
              : `克隆 ${item.repos[0]} 失败：主机还不认识这台服务器的主机密钥。请先在终端用 ssh 连一次这台服务器，核对并确认密钥后重试。`);
          }
          if (/Permission denied|Authentication failed|could not read Username|Repository not found/i.test(text)) {
            throw new Error(`克隆 ${item.repos[0]} 被拒绝：主机的 git 凭据访问不了 ${shownUrl(run.url)}（缺 SSH 密钥或 gh 登录）。登录后重试。`);
          }
          throw error;
        }
        current.cloned.push(item.repos[0]);
        return;
      }
      case 'tool': {
        const ended = await hostEnv.installOnly(run.tool, run.version, current.abort.signal);
        if (ended.state !== 'done') throw new Error(ended.error ?? `安装 ${run.tool} ${run.version} 没有完成。`);
        return;
      }
      case 'setup': {
        const check = await runLong(bin.sh, ['-c', run.check], { env: commandEnv(), signal: AbortSignal.any([current.abort.signal, closing.signal]),
          timeoutMs: timeouts.checkMs, maxOutput: 1024 * 1024, pidFile, pidFileError: '[rebuild] 无法记录重建命令的进程', cwd: run.dir, onOutput: () => {} });
        current.abort.signal.throwIfAborted();
        if (check.code === 0) return '检查通过，已有，跳过。';
        await command(current, bin.sh, ['-c', run.script], { cwd: run.dir, timeoutMs: timeouts.runMs, what: `${item.label}：执行命令` });
        await command(current, bin.sh, ['-c', run.check], { cwd: run.dir, timeoutMs: timeouts.checkMs, what: `${item.label}：执行后检查` });
        return;
      }
      case 'image': {
        const { image } = run;
        if ('pull' in image) {
          await command(current, bin.docker, ['pull', image.pull], { timeoutMs: timeouts.dockerMs, what: `拉取 ${image.ref} ` });
          await command(current, bin.docker, ['tag', image.pull, image.ref], { timeoutMs: timeouts.inspectMs, what: `给 ${image.ref} 打标签` });
        } else if ('build' in image) {
          await command(current, bin.docker, ['build', '-t', image.ref, '-f', join(run.dir, image.build.file), join(run.dir, image.build.context)],
            { cwd: run.dir, timeoutMs: timeouts.dockerMs, what: `构建 ${image.ref} ` });
        }
        return;
      }
      case 'harness': {
        const row = await harnesses.ensure(run.harness, current.abort.signal);
        if (row.state !== 'ready') throw new Error(row.error ?? `${harnessLabels[run.harness]} 没有装好。`);
        return row.version ? `已装 ${row.version}` : undefined;
      }
      case 'skill':
        await installSkill(run.name, run.source);
        return;
      case 'pi': {
        const pi = harnesses.executable('pi');
        if (!pi) throw new Error('Pi 没有装好，装不了 Pi 包。');
        await command(current, pi, ['install', run.spec], { timeoutMs: timeouts.piMs, what: `pi install ${run.spec} ` });
        return;
      }
      case 'package':
        return;
    }
  }

  async function execute(current: Job, items: Planned[], skip: Set<string>) {
    const result = (id: string) => current.results.find(item => item.id === id)!;
    const packages = items.filter(item => item.run?.kind === 'package' && item.state !== 'present' && !skip.has(item.id));
    for (const item of items) {
      const row = result(item.id);
      if (current.abort.signal.aborted || closing.signal.aborted) { row.state = 'cancelled'; continue; }
      if (skip.has(item.id)) { row.state = 'skipped'; row.message = '没有勾选。'; continue; }
      if (item.state === 'present') { row.state = 'skipped'; row.message = '已有，跳过。'; continue; }
      if (item.state === 'manual' || !item.run) { row.state = 'skipped'; row.message = item.detail ?? '不能自动完成。'; continue; }
      if (row.state !== 'pending') continue;
      row.state = 'running';
      try {
        if (item.run.kind === 'package') {
          // All the missing names in one apt run; each row by dpkg's verdict after it.
          for (const other of packages) result(other.id).state = 'running';
          const names = packages.map(other => (other.run as { name: string }).name);
          log(current, `系统软件包：${names.join(' ')}`);
          const ended = await systemPackages.install(names, current.abort.signal);
          for (const line of ended.log.slice(-40)) log(current, line);
          const after = (await systemPackages.inspect(names)).rows;
          for (const other of packages) {
            const done = after.find(entry => entry.name === (other.run as { name: string }).name)?.installed;
            Object.assign(result(other.id), done ? { state: 'done' } : { state: 'failed', message: ended.error ?? '没有装上。' });
          }
          continue;
        }
        const message = await perform(current, item);
        row.state = 'done';
        if (message) row.message = message;
      } catch (error) {
        if (current.abort.signal.aborted || closing.signal.aborted) { row.state = 'cancelled'; continue; }
        row.state = 'failed';
        row.message = error instanceof HttpError || error instanceof Error ? error.message : messageOf(error);
        for (const other of packages) if (result(other.id).state === 'running') Object.assign(result(other.id), { state: 'failed', message: row.message });
        log(current, row.message);
      }
    }
  }

  function launch(workspace: string, listed: Omit<RebuildView, 'job'>, items: Planned[], skip: Set<string>): Job {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A clone a killed station left half done.
    try {
      for (const name of readdirSync(join(workspace, '.repo'))) {
        if (name.startsWith('.') && name.includes(clonePending)) rmSync(join(workspace, '.repo', name), { recursive: true, force: true });
      }
    } catch { /* no .repo yet */ }
    // And a skill copy one left beside the skills.
    for (const parent of skillTargets(home).map(target => join(target, '..'))) {
      try {
        for (const name of readdirSync(parent)) if (skillPending.test(name)) rmSync(join(parent, name), { recursive: true, force: true });
      } catch { /* no skills yet */ }
    }
    const current: Job = { id: randomUUID(), workspace, state: 'running', startedAt: new Date().toISOString(), started: now(),
      results: items.map(item => ({ id: item.id, label: item.label, group: item.group, state: 'pending' })), log: [], cloned: [],
      abort: new AbortController(), done: Promise.resolve(), listed };
    job = current;
    current.done = (async () => {
      await execute(current, items, skip);
      if (current.abort.signal.aborted || closing.signal.aborted) { current.state = 'cancelled'; return; }
      // The health check runs after every rebuild: what still fails is listed beside the entries that did not.
      try { current.health = await health.checked(); }
      catch (error) { current.healthError = messageOf(error); }
      current.state = current.results.some(item => item.state === 'failed') ? 'failed' : 'done';
    })().catch(error => {
      current.state = 'failed';
      log(current, `重建中断：${messageOf(error)}`);
      console.error(`[rebuild] ${messageOf(error)}`);
    }).finally(() => { current.ended = now(); });
    return current;
  }

  const running = () => job?.state === 'running';

  async function view(path: string): Promise<RebuildView> {
    const workspace = workspaceOf(path);
    const current = job && job.workspace === workspace ? job : undefined;
    // While it runs the page polls: the list it was started from, with where the run is.
    if (current?.state === 'running') return { ...current.listed, job: jobView(current) };
    const { view: listed } = await plan(workspace);
    return { ...listed, ...(current ? { job: jobView(current) } : {}) };
  }

  async function act(input: Data, verify: () => void): Promise<RebuildView | { job?: RebuildJob }> {
    const { action } = input;
    if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
    if (action === 'cancel') {
      if (Object.keys(input).length !== 1) throw new HttpError(400, 'Expected only the action.');
      verify();
      const current = job;
      if (current?.state !== 'running') throw new HttpError(409, '没有进行中的重建。', { code: 'no-job' });
      current.abort.abort();
      await current.done;
      return { job: jobView(current) };
    }
    const keys = Object.keys(input).sort().join(',');
    if (action !== 'run' || (keys !== 'action,plan,skip,workspace') || typeof input.plan !== 'string' || !Array.isArray(input.skip) ||
        input.skip.length > 1000 || input.skip.some(item => typeof item !== 'string')) {
      throw new HttpError(400, 'Expected action run {workspace, plan, skip} or cancel.');
    }
    const workspace = workspaceOf(input.workspace);
    verify();
    if (running()) throw new HttpError(409, '主机正在重建环境，请等它完成或取消。', { code: 'operation-in-progress' });
    const { view: listed, items } = await plan(workspace);
    verify();
    if (listed.plan !== input.plan) throw new HttpError(409, '清单在你查看之后变了，请看一遍新的清单再执行。', { code: 'plan-changed' });
    if (running()) throw new HttpError(409, '主机正在重建环境，请等它完成或取消。', { code: 'operation-in-progress' });
    launch(workspace, listed, items, new Set(input.skip as string[]));
    return { ...listed, job: jobView(job!) };
  }

  /** GET ?workspace= and POST {action} of /api/host/rebuild. POST is a write (station.ts admits it). */
  const handle: RouteHandler = async (req, res, url, { verify, origin }) => {
    if (url.pathname !== hostRebuildRoute) return false;
    if (req.method === 'GET') {
      if ([...url.searchParams.keys()].join(',') !== 'workspace') throw new HttpError(400, 'Expected ?workspace=<path> only.');
      verify();
      const answer = await view(url.searchParams.get('workspace') ?? '');
      verify();
      json(res, 200, answer);
      return true;
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    if (url.search) throw new HttpError(400, 'The rebuild route does not accept query parameters on POST.');
    if (req.headers.origin !== origin.origin) throw new HttpError(403, 'Workstation Origin required.');
    const input = await readJson(req, 64 * 1024);
    verify();
    json(res, 200, await act(input, verify));
    return true;
  };

  async function close(): Promise<void> {
    closing.abort();
    job?.abort.abort();
    await job?.done;
  }

  return { handle, view, act, close, get busy() { return running(); } };
}
