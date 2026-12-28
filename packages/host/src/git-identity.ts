import { type Principal } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Who the commits made on this host are by. Git's own files hold it all: ~/.gitconfig's [user], and per rule a few
// `[includeIf "hasconfig:remote.*.url:<pattern>"]` sections naming one file this module manages. The include path is
// absolute because `~/` cannot reach the station's config directory. Every other include is the owner's: shown, never
// changed. A write takes git's own lock, ~/.gitconfig.lock, as `git config --global` and `gh auth setup-git` do, so the
// one that comes second fails instead of interleaving. An older git than 2.36 ignores the rules (the page and `pf
// doctor` say so).

const gitIdentityDir = 'git-identity';
const hasconfig = 'hasconfig:remote.*.url:';
const hasconfigMinimum = [2, 36] as const;
const gitTimeoutMs = 10_000;
const lockWaitMs = 1_000;
const fileHeader = '# Managed by Polyforge (设置 › 主机 › Git 与 GitHub); edits here are overwritten.\n';

export type GitIdentityGit = { state: 'ready'; version: string; hasconfig: boolean } | { state: 'missing'; error: string };
/** `remote` is a host or host/group; `patterns` are the URL patterns it covers. */
export type GitIdentityRule = { id: string; remote: string; name?: string; email?: string; patterns: string[] };
/** An include this module does not manage. `conditions`: '' = unconditional. */
export type GitIdentityManual = { path: string; conditions: string[]; name?: string; email?: string; unreadable?: true };
export type GitIdentityStatus = {
  git: GitIdentityGit;
  file: string;
  managedDir: string;
  default: { name?: string; email?: string };
  rules: GitIdentityRule[];
  manual: GitIdentityManual[];
};

export type GitIdentityOptions = {
  home?: string;
  /** git is looked up on its PATH. */
  env?: NodeJS.ProcessEnv;
  /** default ~/.config/polyforge */
  configDir?: string;
};

type Ran = { code: number | null; stdout: string; stderr: string; error?: string };

/**
 * https, https with userinfo, ssh:// and scp-like remotes. A host alone also covers scp-like ones with no group
 * (`git@host:repo`).
 */
export function rulePatterns(remote: string): string[] {
  const slash = remote.indexOf('/');
  const host = slash < 0 ? remote : remote.slice(0, slash);
  const tail = slash < 0 ? '**' : `${remote.slice(slash + 1)}/**`;
  const scp = slash < 0 ? [`*@${host}:*`, `*@${host}:*/**`] : [`*@${host}:${tail}`];
  return [`https://${host}/${tail}`, `https://*@${host}/${tail}`, `ssh://*@${host}/${tail}`, ...scp];
}

/** '' when it has no https pattern. */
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
 * A pasted URL (https://…, ssh://…, git@host:group), a trailing `/**` or `.git` all come down to `host[/group…]`;
 * anything else is refused.
 */
export function normalizeRemote(value: unknown): string {
  if (typeof value !== 'string') throw new PfError('HTTP-400', badRemote);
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
    throw new PfError('HTTP-400', badRemote);
  }
  return [host, ...groups].join('/');
}

const control = /[\u0000-\u001f\u007f]/;

/** No `<` or `>`: git's ident syntax. */
export function checkName(value: unknown, required: boolean): string | undefined {
  const name = typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : undefined;
  if (name === undefined || name.length > 100 || control.test(name) || /[<>]/.test(name)) throw new PfError('HTTP-400', '名字不能超过 100 个字符，也不能含 < > 或换行。');
  if (!name && required) throw new PfError('HTTP-400', '请填写名字。');
  return name || undefined;
}

/** `local@domain`, no space, `<` or `>`. */
export function checkEmail(value: unknown): string {
  const email = typeof value === 'string' ? value.trim() : '';
  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(email) || email.length > 254) throw new PfError('HTTP-400', '请填写有效的邮箱，例如 you@example.com。');
  return email;
}

/** An unreadable version counts as new enough, as in `pf doctor`. */
export function supportsHasconfig(version: string): boolean {
  const match = /(\d+)\.(\d+)/.exec(version);
  if (!match) return true;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > hasconfigMinimum[0] || (major === hasconfigMinimum[0] && minor >= hasconfigMinimum[1]);
}

const reSource = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The pattern needs no quoting: normalizeRemote's alphabet has no `"`, `\` or newline. */
function sectionText(pattern: string, id: string, dir: string): string {
  return `[includeIf "${hasconfig}${pattern}"]\n\tpath = ${join(dir, `${id}.gitconfig`)}\n`;
}

/**
 * A section goes only when its header is an includeIf and every key line in it is `path = <dir>/<id>.gitconfig`; every
 * other byte stays.
 */
export function withoutRule(text: string, id: string, dir: string): string {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const header = /^\s*\[/;
  const own = new RegExp(`^\\s*path\\s*=\\s*${reSource(join(dir, `${id}.gitconfig`))}\\s*$`);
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

export function withUserSection(text: string): string {
  return /^\s*\[\s*user\s*\]/im.test(text) ? text : `[user]\n${text}`;
}

export function createGitIdentity({ home = homedir(), env: baseEnv = process.env, configDir }: GitIdentityOptions = {}) {
  const path = baseEnv.PATH?.split(':').filter(isAbsolute).join(':') || '/usr/local/bin:/usr/bin:/bin';
  // No inherited GIT_*, no system config (it is not ours to show), no prompt.
  const env = { HOME: home, PATH: path, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const file = join(home, '.gitconfig');
  const dir = join(configDir ?? join(home, '.config', 'polyforge'), gitIdentityDir);
  const managedPath = new RegExp(`^${reSource(dir)}/([0-9a-f]{8})\\.gitconfig$`);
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

  /** In file order; [] for a missing file. */
  async function entries(path: string): Promise<[string, string][]> {
    const ran = await git(['config', '--file', path, '--null', '--list']);
    if (ran.code !== 0) {
      try { await stat(path); }
      catch { return []; }
      const said = ran.stderr.trim().split('\n').at(-1) ?? '';
      throw new PfError('HTTP-409', `无法读取 ${shown(path)}${said ? `：${said}` : ''}`);
    }
    return ran.stdout.split('\0').filter(Boolean).map(entry => {
      const newline = entry.indexOf('\n');
      return newline < 0 ? [entry, ''] : [entry.slice(0, newline), entry.slice(newline + 1)];
    });
  }

  const shown = (path: string) => path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
  /** As git reads it: a relative path is next to ~/.gitconfig. */
  const resolved = (value: string) => value.startsWith('~/') ? join(home, value.slice(2)) : isAbsolute(value) ? value : join(home, value);

  /** The last value wins, as in git; undefined for a missing or unreadable file. */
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
      git: await gitState(), file: '~/.gitconfig', managedDir: `${dir}/`,
      default: { ...(name && { name }), ...(email && { email }) }, rules: ruleList, manual: manualList,
    };
  }

  /** A refusal carries git's own last line. */
  async function setValue(path: string, key: string, value: string): Promise<void> {
    const ran = await git(['config', '--file', path, key, value]);
    if (ran.code === 0) return;
    const said = (ran.error ?? ran.stderr.trim().split('\n').at(-1)) || `退出码 ${ran.code}`;
    throw new PfError('HTTP-409', `写入 ${key} 失败：${said}`);
  }

  /** Written beside it by git, for git's quoting, then renamed into place. */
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
   * Runs under git's lock: `change` makes the new text, git writes `values` into the locked copy, and the copy is
   * renamed over the file. Any failure leaves the file as it was.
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
        if (performance.now() >= deadline) throw new PfError('HTTP-409', '另一个程序正在修改 ~/.gitconfig（~/.gitconfig.lock 存在），请稍后再试。');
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

  /** Another managed rule with the same remote, or a manual include on one of the patterns. */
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

  async function act(input: Record<string, unknown>, verify: () => void): Promise<GitIdentityStatus> {
    const { action } = input;
    const current = await status();
    if (current.git.state !== 'ready') throw new PfError('HTTP-409', `此主机的 git 无法运行：${current.git.error}`);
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
      if (refused) throw new PfError('HTTP-409', refused);
      const id = await newId();
      await writeInclude(id, name, email);
      try {
        await editConfig(text => `${text}${text && !text.endsWith('\n') ? '\n' : ''}${rulePatterns(remote).map(pattern => sectionText(pattern, id, dir)).join('')}`, [], verify);
      } catch (error) {
        await rm(join(dir, `${id}.gitconfig`), { force: true });
        throw error;
      }
      return status();
    }
    const id = typeof input.id === 'string' ? input.id : '';
    const rule = current.rules.find(entry => entry.id === id);
    if (action === 'update') {
      if (!rule) throw new PfError('HTTP-404', '这条规则已经不在了，请刷新。');
      const remote = normalizeRemote(input.remote);
      const name = checkName(input.name, false);
      const email = checkEmail(input.email);
      const refused = conflicts(current, remote, id);
      if (refused) throw new PfError('HTTP-409', refused);
      const samePatterns = rulePatterns(remote).join('\n') === rule.patterns.join('\n');
      verify();
      await writeInclude(id, name, email);
      if (!samePatterns) {
        await editConfig(text => {
          const rest = withoutRule(text, id, dir);
          return `${rest}${rest && !rest.endsWith('\n') ? '\n' : ''}${rulePatterns(remote).map(pattern => sectionText(pattern, id, dir)).join('')}`;
        }, [], verify);
      }
      return status();
    }
    if (action === 'remove') {
      if (!rule) throw new PfError('HTTP-404', '这条规则已经不在了，请刷新。');
      await editConfig(text => withoutRule(text, id, dir), [], verify);
      await rm(join(dir, `${id}.gitconfig`), { force: true });
      return status();
    }
    throw new PfError('HTTP-400', '未知的 Git 身份操作。');
  }

  /** Git's lock covers the other processes. */
  function serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = chain.then(work, work);
    chain = result.catch(() => undefined);
    return result;
  }

  async function read(_principal: Principal, { verify }: { verify(): void }, _signal: AbortSignal) {
    const answer = await status();
    verify();
    return answer;
  }

  function change(_principal: Principal, { body, verify }: { body: Record<string, unknown>; verify(): void }, _signal: AbortSignal) {
    return serialized(() => act(body, verify));
  }

  return { read, change };
}
