import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { object as record } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import type { Data } from './errors.ts';

export const maxClaudeLoginRequestBytes = 4 * 1024;
const maxInputBytes = 2048;
const maxOutputBytes = 32 * 1024;
const retentionMs = 60_000;
const unavailable = '主机未找到可用的 Claude Code。';
const authMethods = new Set(['none', 'oauth_token', 'claude.ai', 'api_key', 'api_key_helper', 'third_party']);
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

function cli() {
  const env = { ...process.env };
  for (const key of ['PF_STATION_PASSWORD', 'PI_WEB_PASSWORD', 'CLAUDECODE', 'NODE_ENV', 'TMUX', 'TMUX_PANE']) delete env[key];
  return env;
}

// Only the official manual authorization URL leaves the PTY. Login output can
// otherwise contain account details, input echoes, credentials or ANSI escapes.
function authorizationLink(output: string): string | undefined {
  const text = stripVTControlCharacters(output);
  for (const [candidate] of text.matchAll(/https:\/\/[^\s<>"'\x00-\x1f\x7f]{1,2048}(?=\s)/g)) {
    let url: URL;
    try { url = new URL(candidate); }
    catch { continue; }
    if (!authorizeEndpoints.has(`${url.origin}${url.pathname}`) || url.username || url.password || url.hash) continue;
    if ([...url.searchParams.keys()].some(key => !authorizeParams.has(key) || url.searchParams.getAll(key).length !== 1)) continue;
    const code = url.searchParams.get('code');
    if (code !== null && code !== 'true') continue;
    if (url.searchParams.get('response_type') !== 'code' || !url.searchParams.get('state') ||
        !manualCallbacks.has(url.searchParams.get('redirect_uri') ?? '')) continue;
    return candidate;
  }
}

type LoginState = 'running' | 'done' | 'failed' | 'cancelled';
type Login = {
  id: string;
  owner: string;
  state: LoginState;
  message: string;
  link?: string;
  deadline: number;
  timer: NodeJS.Timeout;
  child: ChildProcess;
  terminalPid?: number;
  /** The child is pf-pty, which reads JSON frames and ends the login when its stdin closes. */
  framed: boolean;
  stopTimer?: NodeJS.Timeout;
  closed: Promise<void>;
  exited: boolean;
  inputCount: number;
  submitted: boolean;
};

function snapshot(login: Login) {
  return {
    id: login.id,
    state: login.state,
    output: login.link ? `${login.message}\n${login.link}\n` : login.message,
  };
}

export class ClaudeAccount {
  private login?: Login;
  private statusRun?: { child: ChildProcess; result: Promise<Data> };

  private readonly ownerActive: (token: string) => boolean;
  private readonly loginTimeoutMs: number;
  private readonly select: () => string | undefined;
  private readonly darwinPty?: string;

  /**
   * `select`: the Claude Code to run (harnesses.ts); none when it answers undefined. `darwinPty`: the Bundle's pf-pty,
   * which gives the login its terminal on a Mac.
   */
  constructor(ownerActive: (token: string) => boolean, loginTimeoutMs = 10 * 60_000, select: () => string | undefined,
    darwinPty?: string) {
    this.ownerActive = ownerActive;
    this.loginTimeoutMs = loginTimeoutMs;
    this.select = select;
    this.darwinPty = darwinPty;
  }

  get busy(): boolean { return this.login !== undefined && !this.login.exited; }

  status(): Promise<Data> {
    if (this.statusRun) return this.statusRun.result;
    const binary = this.select();
    if (!binary) return Promise.resolve({ available: false, loggedIn: null, reason: unavailable });
    const env = cli();
    let child!: ChildProcess;
    const result = new Promise<Data>(resolve => {
      child = execFile(binary, ['auth', 'status'], {
        env, timeout: 5000, maxBuffer: maxOutputBytes, killSignal: 'SIGKILL',
      }, (error, stdout) => {
        this.statusRun = undefined;
        if (error && error.code !== 1) {
          const available = error.code !== 'ENOENT' && error.code !== 'EACCES';
          resolve({ available, loggedIn: null, reason: available ? '无法读取 Claude 账号状态。' : unavailable });
          return;
        }
        try {
          const answer = record(JSON.parse(stdout));
          if (typeof answer?.loggedIn === 'boolean') {
            const method = answer.authMethod;
            resolve({ available: true, loggedIn: answer.loggedIn,
              ...(typeof method === 'string' && authMethods.has(method) ? { authMethod: method } : {}) });
            return;
          }
        } catch { /* Only the projected status fields are returned. */ }
        resolve({ available: true, loggedIn: null, reason: '无法读取 Claude 账号状态。' });
      });
    });
    child.stdin?.end();
    this.statusRun = { child, result };
    return result;
  }

  get(owner: string, id: unknown) {
    this.revokeInactive();
    const login = this.login;
    if (!login || login.id !== id || login.owner !== owner) throw failure(404, '未找到此次 Claude 登录。');
    return snapshot(login);
  }

  async action(owner: string, body: Data) {
    this.revokeInactive();
    const { action, id, input } = body;
    const fields = action === 'start' ? ['action'] : action === 'cancel' ? ['action', 'id'] : ['action', 'id', 'input'];
    if (Object.keys(body).some(key => !fields.includes(key))) throw failure(400, 'Claude 登录请求包含不支持的字段。');
    if (action === 'start') return this.start(owner);
    if (action !== 'input' && action !== 'cancel') throw failure(400, '不支持此 Claude 登录操作。');
    const login = this.login;
    if (!login || login.id !== id || login.owner !== owner) throw failure(404, '未找到此次 Claude 登录。');
    if (action === 'cancel') {
      this.stop(login, 'cancelled', '已取消 Claude Code 登录。');
      await login.closed;
      return snapshot(login);
    }
    if (typeof input !== 'string' || /[^ -~]/.test(input) || input.length > maxInputBytes) {
      throw failure(400, '授权码须为一行可打印字符，最多 2048 字节。');
    }
    if (login.state !== 'running' || !login.link || login.inputCount >= 4 || login.submitted || !login.child.stdin?.writable) {
      throw failure(409, 'Claude Code 当前不接受登录输入。');
    }
    login.inputCount++;
    if (input.length) {
      login.submitted = true;
      login.message = '授权码已提交，正在等待 Claude Code。';
    }
    login.child.stdin.write(login.framed
      ? `${JSON.stringify({ type: 'input', data: Buffer.from(`${input}\n`).toString('base64') })}\n` : `${input}\n`);
    return snapshot(login);
  }

  private start(owner: string) {
    const current = this.login;
    if (current && !current.exited) {
      if (current.state === 'running' && current.owner === owner) return snapshot(current);
      throw failure(409, '另一次 Claude Code 登录仍在进行。');
    }
    if (current) this.forget(current);
    const binary = this.select();
    if (!binary) throw failure(503, unavailable);
    const env = cli();
    // The owner completes browser authorization for this attempt.
    delete env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN;
    delete env.CLAUDE_CODE_OAUTH_SCOPES;
    const mac = process.platform === 'darwin';
    if (mac && !this.darwinPty) throw failure(503, '此主机没有登录要用的终端程序。');
    // macOS's script(1) lacks these options and refuses a stdin that is no terminal; pf-pty is wide enough to keep the
    // link on one line. Elsewhere script invokes /bin/sh with a constant program. The optional service
    // binary override is one quoted argument and browser input only goes to stdin.
    const child = mac ? spawn(this.darwinPty!, ['400', '50', binary, 'auth', 'login'], {
      env: { ...env, BROWSER: '/usr/bin/false', TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'ignore'],
    }) : spawn('/usr/bin/script', [
      '-q', '-e', '-f', '-E', 'never', '-c', 'printf "%s\\n" "$$" >&3; exec "$PF_CLAUDE_LOGIN_BIN" auth login 3>&-', '/dev/null',
    ], {
      env: { ...env, SHELL: '/bin/sh', PF_CLAUDE_LOGIN_BIN: binary, BROWSER: '/bin/false', TERM: 'dumb' },
      stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
    });
    const login: Login = {
      id: randomUUID(), owner, state: 'running', message: '正在启动 Claude Code 登录…', deadline: Date.now() + this.loginTimeoutMs,
      child, timer: setInterval(() => this.revokeInactive(), Math.min(1000, this.loginTimeoutMs)),
      closed: new Promise(resolve => child.once('close', () => resolve())), exited: false, inputCount: 0, submitted: false, framed: mac,
    };
    login.timer.unref();
    this.login = login;
    const pidPipe = child.stdio[3];
    let pidLine = '';
    pidPipe?.on('error', () => this.stop(login, 'failed', '无法启动 Claude Code 登录。'));
    pidPipe?.on('data', (chunk: Buffer) => {
      pidLine += chunk.toString('ascii');
      if (pidLine.length > 16 || pidLine.includes('\n')) {
        pidPipe.destroy();
        const match = /^([1-9][0-9]{0,9})\n$/.exec(pidLine);
        if (match) login.terminalPid = Number(match[1]);
        if (login.state !== 'running') this.terminateTerminal(login);
      }
    });
    let bytes = 0;
    let startup = '';
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      if (login.state !== 'running') return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxOutputBytes) {
        this.stop(login, 'failed', 'Claude Code 登录输出超出上限。');
        return;
      }
      if (login.link || login.submitted) return;
      startup += chunk;
      login.link = authorizationLink(startup);
      if (login.link) {
        startup = '';
        login.message = '请打开 Claude Code 官方链接，把授权码粘贴到这里。';
      }
    });
    child.stdin!.on('error', () => this.stop(login, 'failed', 'Claude Code 无法接收登录输入。'));
    child.on('error', () => this.stop(login, 'failed', '无法启动 Claude Code 登录。'));
    child.once('close', code => {
      startup = '';
      login.exited = true;
      clearTimeout(login.stopTimer);
      if (login.state === 'running') {
        this.stop(login, code === 0 ? 'done' : 'failed', code === 0 ? 'Claude Code 登录完成。' : 'Claude Code 登录失败。');
      }
      clearInterval(login.timer);
      if (this.login === login && this.ownerActive(login.owner)) {
        login.timer = setTimeout(() => this.forget(login), retentionMs);
        login.timer.unref();
      } else this.forget(login);
    });
    return snapshot(login);
  }

  private stop(login: Login, state: Exclude<LoginState, 'running'>, message: string): void {
    if (login.state !== 'running') return;
    login.state = state;
    login.message = message;
    login.link = undefined;
    if (!login.exited) {
      this.terminateTerminal(login);
      login.stopTimer = setTimeout(() => login.child.kill('SIGTERM'), 2000);
      login.stopTimer.unref();
    }
  }

  private terminateTerminal(login: Login): void {
    if (login.framed) {
      login.child.stdin!.destroy();
      return;
    }
    const wrapper = login.child.pid;
    const terminal = login.terminalPid;
    if (!wrapper || !terminal) return;
    try {
      // Kill the direct PTY child so script can reap it. Older script versions
      // can leave a zombie when signalled if the container has no init reaper.
      const children = readFileSync(`/proc/${wrapper}/task/${wrapper}/children`, 'utf8');
      if (children.trim().split(/\s+/).includes(String(terminal))) process.kill(terminal, 'SIGKILL');
    } catch { /* The child may have exited before the signal. */ }
  }

  private forget(login: Login): void {
    clearTimeout(login.timer);
    if (this.login === login) this.login = undefined;
  }

  revokeInactive(): void {
    const login = this.login;
    if (!login) return;
    if (!this.ownerActive(login.owner)) {
      this.stop(login, 'cancelled', '已取消 Claude Code 登录。');
      if (login.exited) this.forget(login);
    } else if (Date.now() >= login.deadline) {
      this.stop(login, 'failed', 'Claude Code 登录超时。');
    }
  }

  async close(): Promise<void> {
    const login = this.login;
    if (login) {
      this.stop(login, 'cancelled', '已取消 Claude Code 登录。');
      this.forget(login);
    }
    const statusRun = this.statusRun;
    statusRun?.child.kill('SIGKILL');
    await Promise.all([login?.closed, statusRun?.result]);
  }
}
