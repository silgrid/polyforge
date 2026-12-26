// One harness's accounts on this host and the sign-in to them: who may drive a sign-in, one at a time, its deadline, its
// end with the host. What differs between harnesses is an AccountProvider's; nothing here starts a process or logs.
import { randomUUID } from 'node:crypto';
import { firstAccount, gatewayAccount } from '@polyforge/contract';
import type { AccountAbility, AccountEntry, AccountGateway, HarnessAccounts, SignInStatus } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import type { Data } from '../../errors.ts';
import type { QuotaSource } from '../quota/index.ts';
import type { SavedAccounts } from './saved.ts';

export const maxSignInRequestBytes = 4 * 1024;
const maxInputBytes = 2048;
const maxInputs = 4;
const maxNameLength = 60;
const retentionMs = 60_000;
/** The fields each action takes besides `action`. */
const actionFields = new Map<unknown, readonly string[]>([['start', ['account']], ['sign-out', ['account']], ['cancel', ['id']],
  ['input', ['id', 'input']], ['add', ['name']], ['rename', ['account', 'name']], ['enable', ['account']], ['remove', ['account']]]);
export const defaultSignInTimeoutMs = 10 * 60_000;

/** What a sign-in tells the service, after `signIn` returned; once it is stopped only `ended` counts. */
export type SignInReport = {
  /** What the user does next: the official page to open, the code to type there, whether to paste a text back. */
  prompt(step: { link?: string; code?: string; input?: boolean }): void;
  /** It cannot go on, and why: the service stops it. */
  fail(message: string): void;
  /** Nothing of it is left running. */
  ended(signedIn: boolean): void;
};

export type SignInRun = {
  /** Hands the user's text over; false when it cannot be taken. */
  input(text: string): boolean;
  /** Ends it early; `ended` still follows. */
  stop(): void;
};

/** What a harness that keeps several accounts adds: the list of them, and what it runs on while none is picked. */
export type SeveralAccounts = {
  load(): SavedAccounts;
  save(accounts: SavedAccounts): void;
  /** Makes what the new account `id` keeps its sign-in in. */
  create(id: string): void;
  /**
   * Its own configuration, nothing put over it: whether that comes to the first account's login, and what else is in it.
   * Absent where it is that login and never another: the one account there is can then be signed out of while in use.
   */
  unpicked?(signal: AbortSignal): Promise<{ login: boolean; gateway?: Pick<AccountGateway, 'name' | 'manual'> & { ready: boolean } }>;
};

/** One harness's side: its product name, its accounts, its sign-in and, where it has them, its sign-out and its quota. */
export type AccountProvider = {
  name: string;
  /** `signal` aborts with the host's shutdown: what runs by then is killed, nothing starts after. `ids`: the ones to read. */
  read(signal: AbortSignal, ids: string[]): Promise<AccountEntry[]>;
  signIn(report: SignInReport, account: string): SignInRun;
  signOut?(signal: AbortSignal, account: string): Promise<void>;
  several?: SeveralAccounts;
  quota?: QuotaSource;
};

/** Called when these ids are signed out or gone, or, `ended`, when a sign-in to one that succeeded or a sign-out has just ended. */
export type AccountsChanged = (ids: string[], ended?: 'sign-in' | 'sign-out') => void;

export const notFound = (name: string) => `主机未找到可用的 ${name}。`;
export const unavailable = (name: string): AccountEntry[] => [{ id: firstAccount, state: 'unavailable', reason: notFound(name) }];

type Attempt = SignInStatus & {
  account: string;
  owner: string;
  deadline: number;
  timer: NodeJS.Timeout;
  run?: SignInRun;
  over: boolean;
  closed: Promise<void>;
  inputs: number;
};

const status = ({ id, state, message, link, code, input }: Attempt): SignInStatus =>
  ({ id, state, message, ...(link && { link }), ...(code && { code }), ...(input && { input }) });

/** The rows with what can be asked of each. Without one picked, the harness's own configuration says which is in use. */
function listed(accounts: AccountEntry[], { names, picked }: SavedAccounts,
  unpicked: Awaited<ReturnType<NonNullable<SeveralAccounts['unpicked']>>> | undefined): HarnessAccounts {
  const { login, gateway } = unpicked ?? { login: true };
  const alone = !unpicked && accounts.length === 1;
  const used = picked ?? (gateway && !login ? gatewayAccount : firstAccount);
  const state = (id: string, ready: boolean, can: AccountAbility[]) => id === used ? { inUse: true as const, can }
    : { can: ready ? ['enable' as const, ...can] : can };
  return {
    accounts: accounts.map(account => {
      const { id } = account, signedIn = account.state === 'signed-in';
      return { ...account, name: names[id]!, ...state(id, signedIn, ['rename',
        ...((id !== used || alone) && signedIn ? ['sign-out' as const] : []), ...(id !== used && id !== firstAccount ? ['remove' as const] : [])]) };
    }),
    ...(gateway && { gateway: { id: gatewayAccount, name: gateway.name, ...(gateway.manual && { manual: true as const }),
      ...state(gatewayAccount, gateway.ready, []) } }),
  };
}

export class HarnessAccountService {
  private attempt?: Attempt;
  private signingOut?: Promise<void>;
  private readonly reads = new Set<Promise<unknown>>();
  private readonly shutdown = new AbortController();
  private readonly provider: AccountProvider;
  private readonly ownerActive: (token: string) => boolean;
  private readonly timeoutMs: number;
  private readonly changed: AccountsChanged;

  constructor(provider: AccountProvider, ownerActive: (token: string) => boolean, timeoutMs: number, changed: AccountsChanged) {
    this.provider = provider;
    this.ownerActive = ownerActive;
    this.timeoutMs = timeoutMs;
    this.changed = changed;
  }

  get busy(): boolean { return this.attempt !== undefined && !this.attempt.over; }
  private get closed(): boolean { return this.shutdown.signal.aborted; }

  async accounts(): Promise<HarnessAccounts> {
    const { name, several } = this.provider;
    if (this.closed) return { accounts: unavailable(name) };
    const { signal } = this.shutdown;
    const saved = several?.load();
    const read = Promise.all([this.provider.read(signal, saved ? Object.keys(saved.names) : [firstAccount]), several?.unpicked?.(signal)]);
    this.reads.add(read);
    try {
      const [accounts, unpicked] = await read;
      const signedOut = accounts.filter(({ state }) => state === 'signed-out').map(({ id }) => id);
      if (signedOut.length) this.changed(signedOut);
      if (this.closed) return { accounts: unavailable(name) };
      return saved ? listed(accounts, saved, unpicked) : { accounts };
    } finally { this.reads.delete(read); }
  }

  get(owner: string, id: unknown): SignInStatus {
    this.revokeInactive();
    return status(this.find(owner, id));
  }

  async action(owner: string, body: Data): Promise<SignInStatus | HarnessAccounts> {
    const { name } = this.provider;
    if (this.closed) throw failure(503, notFound(name));
    this.revokeInactive();
    const { action, id, input } = body;
    const fields = actionFields.get(action) ?? [];
    if (Object.keys(body).some(key => key !== 'action' && !fields.includes(key)) || 'account' in body && !this.provider.several) {
      throw failure(400, `${name} 登录请求包含不支持的字段。`);
    }
    if (action === 'start') return this.start(owner, this.known(body.account));
    if (action === 'sign-out') return this.signOut(this.known(body.account));
    if (this.provider.several && (action === 'add' || action === 'rename' || action === 'enable' || action === 'remove')) {
      return this.change(this.provider.several, action, body);
    }
    if (action !== 'input' && action !== 'cancel') throw failure(400, `不支持此 ${name} 登录操作。`);
    const attempt = this.find(owner, id);
    if (action === 'cancel') {
      this.stop(attempt, 'cancelled', `已取消 ${name} 登录。`);
      await attempt.closed;
      return status(attempt);
    }
    if (typeof input !== 'string' || /[^ -~]/.test(input) || input.length > maxInputBytes) {
      throw failure(400, '授权码须为一行可打印字符，最多 2048 字节。');
    }
    if (!attempt.input || attempt.inputs >= maxInputs || !attempt.run?.input(input)) throw failure(409, `${name} 当前不接受登录输入。`);
    attempt.inputs++;
    if (input.length) {
      attempt.input = undefined;
      attempt.message = `授权码已提交，正在等待 ${name}。`;
    }
    return status(attempt);
  }

  private find(owner: string, id: unknown): Attempt {
    const attempt = this.attempt;
    if (!attempt || attempt.id !== id || attempt.owner !== owner) throw failure(404, `未找到此次 ${this.provider.name} 登录。`);
    return attempt;
  }

  private known(account: unknown = firstAccount): string {
    if (account === firstAccount) return account;
    if (typeof account !== 'string' || !Object.hasOwn(this.provider.several!.load().names, account)) throw failure(404, '未找到此账号。');
    return account;
  }

  private async change(several: SeveralAccounts, action: 'add' | Exclude<AccountAbility, 'sign-out'>, body: Data): Promise<HarnessAccounts> {
    const { account, name } = body;
    let id = action === 'enable' && account === gatewayAccount ? gatewayAccount : this.known(account);
    if (action === 'enable' || action === 'remove') await this.permit(action, id);
    else if (typeof name !== 'string' || !name.trim() || name.length > maxNameLength) throw failure(400, `名字须为 1 到 ${maxNameLength} 个字符。`);
    if (action === 'add') several.create(id = randomUUID());
    if (action === 'remove' && this.attempt?.account === id) {
      this.stop(this.attempt, 'cancelled', `已取消 ${this.provider.name} 登录。`);
      await this.attempt.closed;
    }
    const saved = several.load();
    if (action === 'enable') saved.picked = id === gatewayAccount ? undefined : id;
    else if (action === 'remove') delete saved.names[id];
    else saved.names[id] = String(name).trim();
    several.save(saved);
    if (action === 'remove') this.changed([id]);
    return this.accounts();
  }

  /** Refuses what the row of `id` cannot do now, and why. */
  private async permit(action: AccountAbility, id: string): Promise<void> {
    const { accounts, gateway } = await this.accounts();
    const row = [...accounts, gateway].find(row => row?.id === id);
    if (row?.can?.includes(action) || action === 'enable' && row?.inUse) return;
    const signedOut = action === 'sign-out' && accounts.some(account => account.id === id && account.state !== 'signed-in');
    throw failure(409, row?.inUse && !signedOut ? '正在使用的账号不能退出登录或移除，请先启用另一个。' : action === 'remove' ? '默认账号不能移除。'
      : id === gatewayAccount ? '还没有可用的网关，请先保存它的地址和密钥。' : '此账号还没有登录。');
  }

  private start(owner: string, account: string): SignInStatus {
    const { name } = this.provider;
    if (this.signingOut) throw failure(409, `${name} 正在退出登录，暂时不能开始登录。`);
    const current = this.attempt;
    if (current && !current.over) {
      if (current.state === 'running' && current.owner === owner && current.account === account) return status(current);
      throw failure(409, `另一次 ${name} 登录仍在进行。`);
    }
    if (current) this.forget(current);
    const { promise: closed, resolve } = Promise.withResolvers<void>();
    const attempt: Attempt = {
      id: randomUUID(), account, owner, state: 'running', message: `正在启动 ${name} 登录…`, deadline: Date.now() + this.timeoutMs,
      timer: setInterval(() => this.revokeInactive(), Math.max(10, Math.min(1000, this.timeoutMs))).unref(),
      over: false, closed, inputs: 0,
    };
    try {
      attempt.run = this.provider.signIn({
        prompt: ({ link, code, input }) => {
          if (attempt.state !== 'running') return;
          Object.assign(attempt, { link, code, input: input || undefined,
            message: `请打开 ${name} 官方链接，${input ? '把授权码粘贴到这里' : code ? '在网页上输入设备码' : '在网页上完成授权'}。` });
        },
        fail: message => this.stop(attempt, 'failed', message),
        ended: signedIn => {
          attempt.over = true;
          this.stop(attempt, signedIn ? 'done' : 'failed', signedIn ? `${name} 登录完成。` : `${name} 登录失败。`);
          clearInterval(attempt.timer);
          if (signedIn) this.changed([account], 'sign-in');
          if (this.attempt === attempt && this.ownerActive(owner)) {
            attempt.timer = setTimeout(() => this.forget(attempt), retentionMs).unref();
          } else this.forget(attempt);
          resolve();
        },
      }, account);
    } catch (error) {
      clearInterval(attempt.timer);
      throw error;
    }
    this.attempt = attempt;
    return status(attempt);
  }

  private async signOut(account: string): Promise<HarnessAccounts> {
    const { name } = this.provider;
    if (!this.provider.signOut) throw failure(400, `${name} 不支持退出登录。`);
    if (this.provider.several) await this.permit('sign-out', account);
    if (this.busy) throw failure(409, `另一次 ${name} 登录仍在进行。`);
    if (this.signingOut) throw failure(409, `${name} 正在退出登录。`);
    const ended = this.attempt;
    this.signingOut = this.provider.signOut(this.shutdown.signal, account);
    try { await this.signingOut; }
    finally { this.signingOut = undefined; }
    this.changed([account], 'sign-out');
    if (ended) this.forget(ended);
    return this.accounts();
  }

  private stop(attempt: Attempt, state: Exclude<SignInStatus['state'], 'running'>, message: string): void {
    if (attempt.state !== 'running') return;
    Object.assign(attempt, { state, message, link: undefined, code: undefined, input: undefined });
    if (!attempt.over) attempt.run?.stop();
  }

  private forget(attempt: Attempt): void {
    clearTimeout(attempt.timer);
    if (this.attempt === attempt) this.attempt = undefined;
  }

  /** Ends a sign-in whose starter signed out of the host, or whose time is up. */
  revokeInactive(): void {
    const attempt = this.attempt;
    if (!attempt) return;
    const { name } = this.provider;
    if (!this.ownerActive(attempt.owner)) {
      this.stop(attempt, 'cancelled', `已取消 ${name} 登录。`);
      if (attempt.over) this.forget(attempt);
    } else if (Date.now() >= attempt.deadline) this.stop(attempt, 'failed', `${name} 登录超时。`);
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    const attempt = this.attempt;
    if (attempt) {
      this.stop(attempt, 'cancelled', `已取消 ${this.provider.name} 登录。`);
      this.forget(attempt);
    }
    await Promise.allSettled([attempt?.closed, this.signingOut, ...this.reads]);
  }
}
