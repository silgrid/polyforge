import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError, json, readJson } from './http.ts';
import type { Data } from './http.ts';
import type { RouteHandler } from './workspace-index.ts';

// 设置 › 主机 › Git 与 GitHub: who the commits made on this host are by. The truth lives only in git's own files under the
// station HOME — no state of ours: the default identity is ~/.gitconfig's user.name/user.email; each override rule is
// a few `[includeIf "hasconfig:remote.*.url:<pattern>"]` sections whose path names one file this module manages,
// ~/.config/polyforge/git-identity/<id>.gitconfig, holding the rule's [user]. A rule takes a host or host/group
// (github.com/GMISWE) and covers its https, https-with-userinfo, ssh:// and scp-like remotes. Every other include in
// ~/.gitconfig is the owner's own (manual): read and shown, never changed — this module edits only its own lines.
// A write takes git's own lock (~/.gitconfig.lock, created exclusively, as git config does), writes the new file into
// it and renames it over ~/.gitconfig: `git config --global` and `gh auth setup-git` take the same lock, so the one
// that comes second fails instead of interleaving. Values are written by `git config --file` (git's quoting).
// hasconfig:remote.*.url needs git 2.36; an older git ignores the rules (the page and `pf doctor` say so).

export const gitIdentityRoute = '/api/settings/git-identity';
/** The managed include files, relative to HOME; the sections name them with `~/` (git expands it). */
export const managedDir = '.config/polyforge/git-identity';
const managedPrefix = `~/${managedDir}/`;
const managedPath = /^~\/\.config\/polyforge\/git-identity\/([0-9a-f]{8})\.gitconfig$/;
const hasconfig = 'hasconfig:remote.*.url:';
const hasconfigMinimum = [2, 36] as const;
const gitTimeoutMs = 10_000;
const lockWaitMs = 1_000;
const fileHeader = '# Managed by Polyforge (设置 › 主机 › Git 与 GitHub); edits here are overwritten.\n';

export type GitIdentityGit = { state: 'ready'; version: string; hasconfig: boolean } | { state: 'missing'; error: string };
/** One override rule of this module: `remote` is a host or host/group; `patterns` the URL patterns it covers. */
export type GitIdentityRule = { id: string; remote: string; name?: string; email?: string; patterns: string[] };
/** One include of ~/.gitconfig this module does not manage: its conditions ('' = unconditional) and its identity. */
export type GitIdentityManual = { path: string; conditions: string[]; name?: string; email?: string; unreadable?: true };
export type GitIdentityStatus = {
  git: GitIdentityGit;
  file: string;
  managedDir: string;
  default: { name?: string; email?: string };
  rules: GitIdentityRule[];
  manual: GitIdentityManual[];
  /** Why this host takes no writes (an outdated Mac app or image keeps HOME off the data volume). */
  issue?: string;
};

export type GitIdentityOptions = {
  /** station-preflight.ts: HOME is off the data volume, so nothing is written under it. */
  stationIssue?: string;
  home?: string;
  /** PATH's source (git is looked up on it). */
  env?: NodeJS.ProcessEnv;
};

type Ran = { code: number | null; stdout: string; stderr: string; error?: string };

/** The URL patterns one rule covers. A host alone also covers scp-like remotes with no group (`git@host:repo`). */
export function rulePatterns(remote: string): string[] {
  const slash = remote.indexOf('/');
  const host = slash < 0 ? remote : remote.slice(0, slash);
  const tail = slash < 0 ? '**' : `${remote.slice(slash + 1)}/**`;
  const scp = slash < 0 ? [`*@${host}:*`, `*@${host}:*/**`] : [`*@${host}:${tail}`];
  return [`https://${host}/${tail}`, `https://*@${host}/${tail}`, `ssh://*@${host}/${tail}`, ...scp];
}

/** The rule's remote read back from its https pattern ('' when it has none). */
function remoteOf(patterns: readonly string[]): string {
  for (const pattern of patterns) {
    const match = /^https:\/\/([^/*@]+)\/(.*)$/.exec(pattern);
    if (!match) continue;
    const rest = match[2] === '**' ? '' : match[2].replace(/\/\*\*$/, '');
    return rest ? `${match[1]}/${rest}` : match[1];
  }
  return '';
}

const hostPart = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const groupPart = /^[A-Za-z0-9._-]+$/;
const badRemote = '远程地址要写成「主机」或「主机/组织」，例如 github.com/GMISWE。';

/**
 * A rule's remote from what the owner typed: a pasted URL (https://…, ssh://…, git@host:group), a trailing `/**` or
 * `.git` all come down to `host[/group…]`; anything else is refused.
 */
export function normalizeRemote(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, badRemote);
  let text = value.trim();
  let host: string;
  let path: string;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(text);
  if (scheme) {
    text = text.slice(scheme[0].length).replace(/^[^@/]*@/, '');
    const slash = text.indexOf('/');
    host = slash < 0 ? text : text.slice(0, slash);
    path = slash < 0 ? '' : text.slice(slash + 1);
  } else {
    const scp = /^(?:[^@/:]+@)?([^/:]+):(.*)$/.exec(text);
    if (scp) [host, path] = [scp[1], scp[2]];
    else {
      const slash = text.indexOf('/');
      host = slash < 0 ? text : text.slice(0, slash);
      path = slash < 0 ? '' : text.slice(slash + 1);
    }
  }
  host = host.toLowerCase();
  path = path.replace(/(?:\/\*\*|\/\*|\/)+$/, '').replace(/^\*\*$|^\*$/, '').replace(/\.git$/, '');
  const groups = path ? path.split('/') : [];
  if (!hostPart.test(host) || host.length > 253 || groups.length > 8 || groups.some(group => !groupPart.test(group) || group === '.' || group === '..')) {
    throw new HttpError(400, badRemote);
  }
  return [host, ...groups].join('/');
}

const control = /[\u0000-\u001f\u007f]/;

/** A name: up to 100 characters, no control character and no `<` `>` (git's ident syntax). */
export function checkName(value: unknown, required: boolean): string | undefined {
  const name = typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : undefined;
  if (name === undefined || name.length > 100 || control.test(name) || /[<>]/.test(name)) throw new HttpError(400, '名字不能超过 100 个字符，也不能含 < > 或换行。');
  if (!name && required) throw new HttpError(400, '请填写名字。');
  return name || undefined;
}

/** An email: `local@domain`, no space, `<` or `>`. */
export function checkEmail(value: unknown): string {
  const email = typeof value === 'string' ? value.trim() : '';
  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(email) || email.length > 254) throw new HttpError(400, '请填写有效的邮箱，例如 you@example.com。');
  return email;
}

/** `git version 2.43.0` → whether hasconfig:remote.*.url works (2.36+); an unreadable version counts as new enough (pf doctor's rule). */
export function supportsHasconfig(version: string): boolean {
  const match = /(\d+)\.(\d+)/.exec(version);
  if (!match) return true;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > hasconfigMinimum[0] || (major === hasconfigMinimum[0] && minor >= hasconfigMinimum[1]);
}

/** The header line of one managed section (the pattern carries no `"`, `\` or newline: normalizeRemote's alphabet). */
function sectionText(pattern: string, id: string): string {
  return `[includeIf "${hasconfig}${pattern}"]\n\tpath = ${managedPrefix}${id}.gitconfig\n`;
}

/**
 * The text without the sections that include the managed file of `id`: a section goes only when its header is an
 * includeIf and every key line in it is `path = ~/.config/polyforge/git-identity/<id>.gitconfig`; just its header and
 * those lines leave, every other byte stays.
 */
export function withoutRule(text: string, id: string): string {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const header = /^\s*\[/;
  const own = new RegExp(`^\\s*path\\s*=\\s*~/\\.config/polyforge/git-identity/${id}\\.gitconfig\\s*$`);
  const keep: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^\s*\[\s*includeIf\s+"[^"]*"\s*\]\s*$/i.test(line.replace(/\r?\n$/, ''))) {
      keep.push(line);
      continue;
    }
    let end = i + 1;
    while (end < lines.length && !header.test(lines[end])) end++;
    const body = lines.slice(i + 1, end);
    const keys = body.filter(entry => !/^\s*(?:[#;].*)?\r?\n?$/.test(entry));
    if (keys.length === 0 || !keys.every(entry => own.test(entry.replace(/\r?\n$/, '')))) {
      keep.push(line);
      continue;
    }
    keep.push(...body.filter(entry => !keys.includes(entry)));
    i = end - 1;
  }
  return keep.join('');
}

/** A file's text with a `[user]` header first unless it already has a [user] section. */
export function withUserSection(text: string): string {
  return /^\s*\[\s*user\s*\]/im.test(text) ? text : `[user]\n${text}`;
}

export function createGitIdentity({ stationIssue, home = homedir(), env: baseEnv = process.env }: GitIdentityOptions = {}) {
  const path = baseEnv.PATH?.split(':').filter(isAbsolute).join(':') || '/usr/local/bin:/usr/bin:/bin';
  // A fixed environment: no inherited GIT_*, no system config (it is not ours to show), no prompt.
  const env = { HOME: home, PATH: path, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const file = join(home, '.gitconfig');
  const dir = join(home, managedDir);
  let chain: Promise<unknown> = Promise.resolve();

  function git(args: string[]): Promise<Ran> {
    return new Promise(resolve => {
      execFile('git', args, { env, cwd: home, timeout: gitTimeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 << 20 }, (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout, stderr });
        const code = typeof error.code === 'number' ? error.code : null;
        resolve({ code, stdout, stderr, ...(code === null && { error: error.message }) });
      });
    });
  }

  async function gitState(): Promise<GitIdentityGit> {
    const ran = await git(['version']);
    if (ran.code !== 0) return { state: 'missing', error: (ran.error ?? ran.stderr.trim()) || `git version 退出码 ${ran.code}` };
    const version = ran.stdout.trim().replace(/^git version\s+/, '');
    return { state: 'ready', version, hasconfig: supportsHasconfig(version) };
  }

  /** `git config --file <path> --list`: the entries in file order ([] for a missing file). */
  async function entries(path: string): Promise<[string, string][]> {
    const ran = await git(['config', '--file', path, '--null', '--list']);
    if (ran.code !== 0) {
      try { await stat(path); }
      catch { return []; }
      const said = ran.stderr.trim().split('\n').at(-1) ?? '';
      throw new HttpError(409, `无法读取 ${shown(path)}${said ? `：${said}` : ''}`);
    }
    return ran.stdout.split('\0').filter(Boolean).map(entry => {
      const newline = entry.indexOf('\n');
      return newline < 0 ? [entry, ''] : [entry.slice(0, newline), entry.slice(newline + 1)];
    });
  }

  const shown = (path: string) => path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
  /** Where git reads an include path from: `~/` is HOME, a relative path is next to ~/.gitconfig. */
  const resolved = (value: string) => value.startsWith('~/') ? join(home, value.slice(2)) : isAbsolute(value) ? value : join(home, value);

  /** The last user.name / user.email of a config file; a missing or unreadable file answers undefined. */
  async function identity(path: string): Promise<{ name?: string; email?: string } | undefined> {
    try {
      await stat(path);
      const list = await entries(path);
      const last = (key: string) => list.filter(([k]) => k === key).at(-1)?.[1] || undefined;
      return { name: last('user.name'), email: last('user.email') };
    } catch { return undefined; }
  }

  async function status(): Promise<GitIdentityStatus> {
    const list = await entries(file);
    const last = (key: string) => list.filter(([k]) => k === key).at(-1)?.[1] || undefined;
    const rules = new Map<string, string[]>();
    const manual = new Map<string, string[]>();
    for (const [key, value] of list) {
      const include = /^include(?:if\.(.*))?\.path$/.exec(key);
      if (!include) continue;
      const condition = include[1] ?? '';
      const id = managedPath.exec(value)?.[1];
      if (id && condition.startsWith(hasconfig)) rules.set(id, [...rules.get(id) ?? [], condition.slice(hasconfig.length)]);
      else manual.set(value, [...manual.get(value) ?? [], condition]);
    }
    const ruleList = await Promise.all([...rules].map(async ([id, patterns]): Promise<GitIdentityRule> => {
      const user = await identity(join(dir, `${id}.gitconfig`));
      return { id, remote: remoteOf(patterns), patterns, ...(user?.name && { name: user.name }), ...(user?.email && { email: user.email }) };
    }));
    const manualList = await Promise.all([...manual].map(async ([path, conditions]): Promise<GitIdentityManual> => {
      const user = await identity(resolved(path));
      return { path, conditions, ...(user ? { ...(user.name && { name: user.name }), ...(user.email && { email: user.email }) } : { unreadable: true }) };
    }));
    const name = last('user.name');
    const email = last('user.email');
    return {
      git: await gitState(), file: '~/.gitconfig', managedDir: `~/${managedDir}/`,
      default: { ...(name && { name }), ...(email && { email }) }, rules: ruleList, manual: manualList,
      ...(stationIssue && { issue: stationIssue }),
    };
  }

  /** `git config --file <path> <key> <value>`, refused with git's own last line. */
  async function setValue(path: string, key: string, value: string): Promise<void> {
    const ran = await git(['config', '--file', path, key, value]);
    if (ran.code === 0) return;
    const said = (ran.error ?? ran.stderr.trim().split('\n').at(-1)) || `退出码 ${ran.code}`;
    throw new HttpError(409, `写入 ${key} 失败：${said}`);
  }

  /** Writes a managed include file: a scratch file next to it, its [user] by git, then renamed into place. */
  async function writeInclude(id: string, name: string | undefined, email: string): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const scratch = join(dir, `.${id}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      const handle = await open(scratch, 'wx', 0o644);
      try { await handle.writeFile(fileHeader); await handle.sync(); }
      finally { await handle.close(); }
      if (name) await setValue(scratch, 'user.name', name);
      await setValue(scratch, 'user.email', email);
      await rename(scratch, join(dir, `${id}.gitconfig`));
    } finally {
      await rm(scratch, { force: true });
    }
  }

  /**
   * One change of ~/.gitconfig under git's lock: `change` turns the current text into the new one, `values` are then
   * written by git into the locked copy, and the copy is renamed over the file. Any failure leaves the file as it was.
   */
  async function editConfig(change: (text: string) => string, values: [string, string][], verify: () => void): Promise<void> {
    let target = file;
    try { target = await realpath(file); } catch { /* not there yet */ }
    const lock = `${target}.lock`;
    let mode = 0o644;
    try { mode = (await stat(target)).mode & 0o7777; } catch { /* a new file */ }
    const deadline = performance.now() + lockWaitMs;
    let handle;
    for (;;) {
      try { handle = await open(lock, 'wx', mode); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (performance.now() >= deadline) throw new HttpError(409, '另一个程序正在修改 ~/.gitconfig（~/.gitconfig.lock 存在），请稍后再试。');
        await delay(50);
      }
    }
    try {
      let text = '';
      try { text = await readFile(target, 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      try { await handle.writeFile(change(text)); }
      finally { await handle.close(); }
      for (const [key, value] of values) await setValue(lock, key, value);
      const synced = await open(lock, 'r');
      try { await synced.sync(); } finally { await synced.close(); }
      verify();
      await rename(lock, target);
    } catch (error) {
      await rm(lock, { force: true });
      throw error;
    }
  }

  /** The pattern conflicts of a rule: another managed rule with the same remote, or a manual include on a pattern. */
  function conflicts(current: GitIdentityStatus, remote: string, id?: string): string | undefined {
    if (current.rules.some(rule => rule.id !== id && rule.remote === remote)) return `已有「${remote}」的规则。`;
    const patterns = new Set(rulePatterns(remote).map(pattern => `${hasconfig}${pattern}`));
    const manual = current.manual.find(entry => entry.conditions.some(condition => patterns.has(condition)));
    if (manual) return `「${remote}」已在手工配置里（${manual.path}），请先在 ~/.gitconfig 里删掉那一条。`;
  }

  async function newId(): Promise<string> {
    for (;;) {
      const id = randomBytes(4).toString('hex');
      try { await stat(join(dir, `${id}.gitconfig`)); } catch { return id; }
    }
  }

  async function act(input: Data, verify: () => void): Promise<GitIdentityStatus> {
    if (stationIssue) throw new HttpError(409, stationIssue);
    const { action } = input;
    const current = await status();
    if (current.git.state !== 'ready') throw new HttpError(409, `此主机的 git 无法运行：${current.git.error}`);
    if (action === 'default') {
      const name = checkName(input.name, true)!;
      const email = checkEmail(input.email);
      await editConfig(withUserSection, [['user.name', name], ['user.email', email]], verify);
      return status();
    }
    if (action === 'add') {
      const remote = normalizeRemote(input.remote);
      const name = checkName(input.name, false);
      const email = checkEmail(input.email);
      const refused = conflicts(current, remote);
      if (refused) throw new HttpError(409, refused);
      const id = await newId();
      await writeInclude(id, name, email);
      try {
        await editConfig(text => `${text}${text && !text.endsWith('\n') ? '\n' : ''}${rulePatterns(remote).map(pattern => sectionText(pattern, id)).join('')}`, [], verify);
      } catch (error) {
        await rm(join(dir, `${id}.gitconfig`), { force: true });
        throw error;
      }
      return status();
    }
    const id = typeof input.id === 'string' ? input.id : '';
    const rule = current.rules.find(entry => entry.id === id);
    if (action === 'update') {
      if (!rule) throw new HttpError(404, '这条规则已经不在了，请刷新。');
      const remote = normalizeRemote(input.remote);
      const name = checkName(input.name, false);
      const email = checkEmail(input.email);
      const refused = conflicts(current, remote, id);
      if (refused) throw new HttpError(409, refused);
      const samePatterns = rulePatterns(remote).join('\n') === rule.patterns.join('\n');
      verify();
      await writeInclude(id, name, email);
      if (!samePatterns) {
        await editConfig(text => {
          const rest = withoutRule(text, id);
          return `${rest}${rest && !rest.endsWith('\n') ? '\n' : ''}${rulePatterns(remote).map(pattern => sectionText(pattern, id)).join('')}`;
        }, [], verify);
      }
      return status();
    }
    if (action === 'remove') {
      if (!rule) throw new HttpError(404, '这条规则已经不在了，请刷新。');
      await editConfig(text => withoutRule(text, id), [], verify);
      await rm(join(dir, `${id}.gitconfig`), { force: true });
      return status();
    }
    throw new HttpError(400, '未知的 Git 身份操作。');
  }

  /** One change at a time in this process (git's lock covers the other processes). */
  function serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = chain.then(work, work);
    chain = result.catch(() => undefined);
    return result;
  }

  /**
   * GET and POST `{action}` of /api/settings/git-identity. Like every settings route it needs the host login cookie,
   * which a step agent never holds: a step agent cannot reach it.
   */
  const handle: RouteHandler = async (req, res, url, { verify }) => {
    if (url.pathname !== gitIdentityRoute) return false;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (req.method === 'GET') {
      const body = await status();
      verify();
      json(res, 200, body);
      return true;
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const input = await readJson(req, 4096);
    verify();
    json(res, 200, await serialized(() => act(input, verify)));
    return true;
  };

  return { handle, status, act: (input: Data, verify: () => void = () => {}) => serialized(() => act(input, verify)) };
}
