import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { failure } from '@polyforge/kernel';
import { agyCommandEnv } from './runtime/proc/env.ts';
import type { Data } from './errors.ts';

export const maxAgyLoginRequestBytes = 4 * 1024;
const maxInputBytes = 2048;
const maxOutputBytes = 32 * 1024;
const retentionMs = 60_000;
const statusTimeoutMs = 5000;
const logoutTimeoutMs = 10_000;
const unavailable = '主机未找到可用的 Antigravity。';
const loginHostRe = /(?:^|\.)(?:antigravity\.google|google\.com)$/;
const sensitiveParamRe = /token|secret|password|credential|api_?key/i;

// The sign-in URL is the only login output that leaves the CLI; stdout may also contain
// account details, echoes or credentials and is otherwise never copied or logged.
function loginLink(output: string): string | undefined {
  const text = stripVTControlCharacters(output);
  for (const [candidate] of text.matchAll(/https:\/\/[^\s<>"'\x00-\x1f\x7f]{1,2048}(?=\s)/g)) {
    let url: URL;
    try { url = new URL(candidate); } catch { continue; }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || !loginHostRe.test(url.hostname)) continue;
    const keys = [...url.searchParams.keys()];
    if (keys.some(key => sensitiveParamRe.test(key) || url.searchParams.getAll(key).length !== 1)) continue;
    if (url.searchParams.get('response_type') !== 'code' || !url.searchParams.get('redirect_uri') || !url.searchParams.get('state')) continue;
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

export class AgyAccount {
  private login?: Login;
  private statusRun?: { child: ChildProcess; result: Promise<Data> };
  private logoutRun?: { child: ChildProcess; result: Promise<void> };
  private statusEpoch = 0;
  private closed = false;

  private readonly ownerActive: (token: string) => boolean;
  private readonly loginTimeoutMs: number;
  private readonly select: () => string | undefined;

  /** `select`: the Antigravity command to run (the internal harness path); none when it answers undefined. */
  constructor(ownerActive: (token: string) => boolean, loginTimeoutMs = 10 * 60_000, select: () => string | undefined) {
    this.ownerActive = ownerActive;
    this.loginTimeoutMs = loginTimeoutMs;
    this.select = select;
  }

  get busy(): boolean { return this.login !== undefined && !this.login.exited; }

  /** Login state comes from `agy login --status` exit status (0 signed in, 1 signed out); stdout is ignored. */
  status(): Promise<Data> {
    if (this.closed) return Promise.resolve({ available: false, loggedIn: null, reason: unavailable });
    if (this.logoutRun) {
      const run = this.logoutRun;
      return run.result.catch(() => {}).then(() => this.status());
    }
    if (this.statusRun) return this.statusRun.result;
    const binary = this.select();
    if (!binary) return Promise.resolve({ available: false, loggedIn: null, reason: unavailable });
    let child!: ChildProcess;
    const epoch = this.statusEpoch;
    const result = new Promise<Data>(resolve => {
      child = execFile(binary, ['login', '--status'], {
        env: agyCommandEnv(), timeout: statusTimeoutMs, maxBuffer: maxOutputBytes, killSignal: 'SIGKILL',
      }, error => {
        if (this.statusRun?.child === child) this.statusRun = undefined;
        if (epoch !== this.statusEpoch) { resolve({ available: true, loggedIn: null, reason: '无法读取 Antigravity 账号状态。' }); return; }
        const code = (error as { code?: number | string | null } | null)?.code;
        if (!error) { resolve({ available: true, loggedIn: true }); return; }
        if (code === 1) { resolve({ available: true, loggedIn: false }); return; }
        if (code === 'ENOENT' || code === 'EACCES') {
          resolve({ available: false, loggedIn: null, reason: unavailable });
          return;
        }
        resolve({ available: true, loggedIn: null, reason: '无法读取 Antigravity 账号状态。' });
      });
    });
    child.stdin?.end();
    this.statusRun = { child, result };
    return result;
  }

  get(owner: string, id: unknown) {
    this.revokeInactive();
    const login = this.login;
    if (!login || login.id !== id || login.owner !== owner) throw failure(404, '未找到此次 Antigravity 登录。');
    return snapshot(login);
  }

  async action(owner: string, body: Data) {
    if (this.closed) throw failure(503, unavailable);
    this.revokeInactive();
    const { action, id, input } = body;
    const fields = action === 'start' || action === 'logout' ? ['action']
      : action === 'cancel' ? ['action', 'id'] : ['action', 'id', 'input'];
    if (Object.keys(body).some(key => !fields.includes(key))) throw failure(400, 'Antigravity 登录请求包含不支持的字段。');
    if (action === 'start') return this.start(owner);
    if (action === 'logout') return this.logout();
    if (action !== 'input' && action !== 'cancel') throw failure(400, '不支持此 Antigravity 登录操作。');
    const login = this.login;
    if (!login || login.id !== id || login.owner !== owner) throw failure(404, '未找到此次 Antigravity 登录。');
    if (action === 'cancel') {
      this.stop(login, 'cancelled', '已取消 Antigravity 登录。');
      await login.closed;
      return snapshot(login);
    }
    if (typeof input !== 'string' || /[^ -~]/.test(input) || input.length > maxInputBytes) {
      throw failure(400, '授权码须为一行可打印字符，最多 2048 字节。');
    }
    if (login.state !== 'running' || !login.link || login.inputCount >= 4 || login.submitted || !login.child.stdin?.writable) {
      throw failure(409, 'Antigravity 当前不接受登录输入。');
    }
    login.inputCount++;
    if (input.length) {
      login.submitted = true;
      login.message = '授权码已提交，正在等待 Antigravity。';
    }
    login.child.stdin.write(`${input}\n`);
    return snapshot(login);
  }

  private invalidateStatus(): void {
    this.statusEpoch++;
    const run = this.statusRun;
    this.statusRun = undefined;
    run?.child.kill('SIGKILL');
  }

  private async logout(): Promise<Data> {
    if (this.login && !this.login.exited) throw failure(409, '另一次 Antigravity 登录仍在进行。');
    if (this.logoutRun) throw failure(409, 'Antigravity 正在退出登录。');
    const binary = this.select();
    if (!binary) throw failure(503, unavailable);
    const staleLogin = this.login;
    this.invalidateStatus();
    let child!: ChildProcess;
    const result = new Promise<void>((resolve, reject) => {
      child = execFile(binary, ['logout'], {
        env: agyCommandEnv(), timeout: logoutTimeoutMs, maxBuffer: maxOutputBytes, killSignal: 'SIGKILL',
      }, error => {
        if (this.logoutRun?.child === child) this.logoutRun = undefined;
        if (error) reject(error); else resolve();
      });
    });
    child.stdin?.end();
    this.logoutRun = { child, result };
    try { await result; }
    catch { throw failure(502, '无法退出 Antigravity 登录。'); }
    if (staleLogin && this.login === staleLogin) this.forget(staleLogin);
    return this.status();
  }

  private start(owner: string) {
    if (this.logoutRun) throw failure(409, 'Antigravity 正在退出登录，暂时不能开始登录。');
    const current = this.login;
    if (current && !current.exited) {
      if (current.state === 'running' && current.owner === owner) return snapshot(current);
      throw failure(409, '另一次 Antigravity 登录仍在进行。');
    }
    if (current) this.forget(current);
    const binary = this.select();
    if (!binary) throw failure(503, unavailable);
    const child = spawn(binary, ['login', '--no-browser'], {
      env: { ...agyCommandEnv(), BROWSER: '/bin/false', TERM: 'dumb', NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const login: Login = {
      id: randomUUID(), owner, state: 'running', message: '正在启动 Antigravity 登录…',
      deadline: Date.now() + this.loginTimeoutMs,
      child, timer: setInterval(() => this.revokeInactive(), Math.max(10, Math.min(1000, this.loginTimeoutMs))),
      closed: new Promise(resolve => child.once('close', () => resolve())), exited: false, inputCount: 0, submitted: false,
    };
    login.timer.unref();
    this.login = login;
    let bytes = 0;
    let startup = '';
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      if (login.state !== 'running') return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxOutputBytes) {
        this.stop(login, 'failed', 'Antigravity 登录输出超出上限。');
        return;
      }
      if (login.link || login.submitted) return;
      startup += chunk;
      login.link = loginLink(startup);
      if (login.link) {
        startup = '';
        login.message = '请打开 Antigravity 官方链接，把授权码粘贴到这里。';
      }
    });
    child.stdin!.on('error', () => this.stop(login, 'failed', 'Antigravity 无法接收登录输入。'));
    child.on('error', () => this.stop(login, 'failed', '无法启动 Antigravity 登录。'));
    child.once('close', code => {
      startup = '';
      login.exited = true;
      clearTimeout(login.stopTimer);
      if (login.state === 'running') {
        this.stop(login, code === 0 ? 'done' : 'failed', code === 0 ? 'Antigravity 登录完成。' : 'Antigravity 登录失败。');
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
      login.child.stdin?.end();
      login.child.kill('SIGTERM');
      login.stopTimer = setTimeout(() => login.child.kill('SIGKILL'), 2000);
      login.stopTimer.unref();
    }
  }

  private forget(login: Login): void {
    clearTimeout(login.timer);
    if (this.login === login) this.login = undefined;
  }

  revokeInactive(): void {
    const login = this.login;
    if (!login) return;
    if (!this.ownerActive(login.owner)) {
      this.stop(login, 'cancelled', '已取消 Antigravity 登录。');
      if (login.exited) this.forget(login);
    } else if (Date.now() >= login.deadline) {
      this.stop(login, 'failed', 'Antigravity 登录超时。');
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const login = this.login;
    if (login) {
      this.stop(login, 'cancelled', '已取消 Antigravity 登录。');
      this.forget(login);
    }
    const statusRun = this.statusRun;
    this.invalidateStatus();
    const logoutRun = this.logoutRun;
    logoutRun?.child.kill('SIGKILL');
    await Promise.all([login?.closed, statusRun?.result, logoutRun?.result.catch(() => {})]);
  }
}
