// Claude Code's side of its accounts: `claude auth status`, `claude auth logout` and `claude auth login`, which needs a
// terminal of its own. Each runs on one account's own login (claude-account.ts).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { firstAccount, object as record } from '@polyforge/contract';
import type { AccountCredential, AccountEntry } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { claudeGateway } from '@polyforge/settings/service';
import { claudeAccountCommand, createClaudeAccountDir, ownConfiguration } from '../../claude-account.ts';
import { claudeQuota } from '../quota/claude.ts';
import { commandSignIn, notStarted, runCommand } from './command-sign-in.ts';
import { savedAccounts, saveAccounts } from './saved.ts';
import { notFound, type AccountProvider, type SignInReport } from './sign-in.ts';

const name = 'Claude Code';
const credentials: Readonly<Record<string, AccountCredential | undefined>> = {
  none: undefined, oauth_token: 'api-key', 'claude.ai': 'login', api_key: 'api-key', api_key_helper: 'api-key', third_party: 'other',
};
const authorizeEndpoints = new Set([
  'https://claude.com/cai/oauth/authorize',
  'https://claude.ai/oauth/authorize',
  'https://console.anthropic.com/oauth/authorize',
  'https://platform.claude.com/oauth/authorize',
]);
const authorizeParams = new Set([
  'code', 'client_id', 'response_type', 'redirect_uri', 'scope', 'code_challenge', 'code_challenge_method', 'state',
  'orgUUID', 'login_hint', 'login_method',
]);
const manualCallbacks = new Set([
  'https://platform.claude.com/oauth/code/callback',
  'https://console.anthropic.com/oauth/code/callback',
]);

/** The short form of the same page (2.1.355): one opaque word that stands for the parameters. */
const shortSearch = /^\?z-[A-Za-z0-9_-]{20,200}$/;

/** The official manual authorization URL, and no other. */
function official(url: URL): boolean {
  const { searchParams } = url;
  const code = searchParams.get('code');
  if (!authorizeEndpoints.has(`${url.origin}${url.pathname}`)) return false;
  return shortSearch.test(url.search) || [...searchParams.keys()].every(key => authorizeParams.has(key) && searchParams.getAll(key).length === 1) &&
    (code === null || code === 'true') && searchParams.get('response_type') === 'code' && Boolean(searchParams.get('state')) &&
    manualCallbacks.has(searchParams.get('redirect_uri') ?? '');
}

function cli() {
  const env = { ...process.env };
  for (const key of ['PF_STATION_PASSWORD', 'PI_WEB_PASSWORD', 'CLAUDECODE', 'NODE_ENV', 'TMUX', 'TMUX_PANE']) delete env[key];
  return env;
}

type Status = Omit<AccountEntry, 'id'>;
const unknown: Status = { state: 'unknown', reason: '无法读取 Claude 账号状态。' };

function parseStatus(stdout: string): Status {
  try {
    const answer = record(JSON.parse(stdout));
    if (typeof answer?.loggedIn !== 'boolean') return unknown;
    const method = answer.authMethod;
    const known = typeof method === 'string' && Object.hasOwn(credentials, method) ? method : undefined;
    // Any ANTHROPIC_AUTH_TOKEN, a gateway's too, reads as oauth_token; only a sign-in names whose it is.
    const credential = known === 'oauth_token' && (answer.email || answer.subscriptionType) ? 'login' : known && credentials[known];
    return { state: answer.loggedIn ? 'signed-in' : 'signed-out',
      ...(credential && { credential }), ...(known && { detail: known }),
      ...(typeof answer.orgName === 'string' && answer.orgName && { organization: answer.orgName }) };
  } catch { return unknown; }
}

/**
 * `select`: the Claude Code to run (harnesses.ts); none when it answers undefined. `state`: the host's state directory.
 * `darwinPty`: the Bundle's pf-pty, which gives the login its terminal on a Mac.
 */
export function claudeProvider(select: () => string | undefined, state: string, darwinPty?: string): AccountProvider {
  const reading = new Map<string | undefined, Promise<Status>>();
  const of = (account: string) => {
    const { env, args } = claudeAccountCommand(state, account);
    return { env: { ...cli(), ...env }, args };
  };

  /** Without `account`: of what Claude Code runs on when nothing is put over its settings and environment. */
  async function run(account: string | undefined, signal: AbortSignal): Promise<Status> {
    const binary = select();
    if (!binary) return { state: 'unavailable', reason: notFound(name) };
    const { env, args } = account ? of(account) : { env: cli(), args: [] };
    const { code, stdout } = await runCommand(binary, [...args, 'auth', 'status'], { env, timeout: 5000, signal }).result;
    // Signed out, it exits 1 with its status.
    if (code === 0 || code === 1) return parseStatus(stdout);
    return notStarted(code) ? { state: 'unavailable', reason: notFound(name) } : unknown;
  }

  function status(account: string | undefined, signal: AbortSignal): Promise<Status> {
    let read = reading.get(account);
    if (!read) reading.set(account, read = run(account, signal).finally(() => reading.delete(account)));
    return read;
  }

  function signIn(report: SignInReport, account: string) {
    const binary = select();
    if (!binary) throw failure(503, notFound(name));
    const { env, args } = of(account);
    const advice = account === firstAccount ? '请在主机的终端里运行 claude auth login 登录。' : '';
    // The owner completes browser authorization for this attempt.
    delete env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN;
    delete env.CLAUDE_CODE_OAUTH_SCOPES;
    if (process.platform === 'darwin') {
      if (!darwinPty) throw failure(503, '此主机没有登录要用的终端程序。');
      // macOS's script(1) lacks the options used below and refuses a stdin that is no terminal; pf-pty is wide enough to
      // keep the link on one line. It reads JSON frames and ends the login when its stdin closes.
      const child = spawn(darwinPty, ['400', '50', binary, ...args, 'auth', 'login'], {
        env: { ...env, BROWSER: '/usr/bin/false', TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'ignore'],
      });
      return commandSignIn(report, { name, child, official, force: 'SIGTERM', advice, stop: () => child.stdin.destroy(),
        encode: line => `${JSON.stringify({ type: 'input', data: Buffer.from(line).toString('base64') })}\n` });
    }
    // script invokes /bin/sh with a constant program. The optional service binary override and the settings are quoted
    // arguments and browser input only goes to stdin.
    const child = spawn('/usr/bin/script', [
      '-q', '-e', '-f', '-E', 'never', '-c', 'printf "%s\\n" "$$" >&3; exec "$PF_CLAUDE_LOGIN_BIN" --settings "$PF_CLAUDE_LOGIN_SETTINGS" auth login 3>&-', '/dev/null',
    ], {
      env: { ...env, SHELL: '/bin/sh', PF_CLAUDE_LOGIN_BIN: binary, PF_CLAUDE_LOGIN_SETTINGS: args.at(-1), BROWSER: '/bin/false', TERM: 'dumb' },
      stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
    });
    let login: number | undefined;
    let stopping = false;
    const killTerminal = () => {
      if (!child.pid || !login) return;
      try {
        // Kill the direct PTY child so script can reap it. Older script versions
        // can leave a zombie when signalled if the container has no init reaper.
        const children = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8');
        if (children.trim().split(/\s+/).includes(String(login))) process.kill(login, 'SIGKILL');
      } catch { /* The child may have exited before the signal. */ }
    };
    const pidPipe = child.stdio[3];
    let pidLine = '';
    pidPipe?.on('error', () => report.fail(`无法启动 ${name} 登录。`));
    pidPipe?.on('data', (chunk: Buffer) => {
      pidLine += chunk.toString('ascii');
      if (pidLine.length > 16 || pidLine.includes('\n')) {
        pidPipe.destroy();
        const match = /^([1-9][0-9]{0,9})\n$/.exec(pidLine);
        if (match) login = Number(match[1]);
        if (stopping) killTerminal();
      }
    });
    return commandSignIn(report, { name, child, official, force: 'SIGTERM', advice, stop: () => { stopping = true; killTerminal(); } });
  }

  return {
    name,
    read: (signal, ids) => Promise.all(ids.map(async id => ({ id, ...await status(id, signal) }))),
    signIn,
    async signOut(signal, account) {
      const binary = select();
      if (!binary) throw failure(503, notFound(name));
      const { env, args } = of(account);
      const { code } = await runCommand(binary, [...args, 'auth', 'logout'], { env, timeout: 10_000, signal }).result;
      if (code !== 0) throw failure(502, `无法退出 ${name} 登录。`);
    },
    several: {
      load: () => savedAccounts(state, 'claude'),
      save: accounts => saveAccounts(state, 'claude', accounts),
      create: id => createClaudeAccountDir(state, id),
      async unpicked(signal) {
        const { state: signedIn, credential } = await status(undefined, signal);
        const login = credential === 'login';
        // Signed in by hand: no connection of the page's stands for it.
        const gateway = claudeGateway() ?? (signedIn === 'signed-in' && !login ? { name: ownConfiguration, manual: true as const, ready: true } : undefined);
        return { login, ...(gateway && { gateway }) };
      },
    },
    quota: claudeQuota(select, of),
  };
}
