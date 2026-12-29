import { harnessFacts } from '@polyforge/contract';
import type { AccountEntry, SignInWay } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { codexAccountEnv, codexAccounts, createCodexAccountDir, markCodexLogin } from '../../codex-account.ts';
import { codexCall, CodexError, type CodexRpc } from '../../codex-rpc.ts';
import { codexQuota } from '../quota/codex.ts';
import { saveAccounts } from './saved.ts';
import { notFound, type AccountProvider, type SignInReport, type SignInRun } from './sign-in.ts';

const name = 'Codex';
const { ways } = harnessFacts.codex.account || {};
const readMs = 10_000;
/** Codex gives a revoked login 10 seconds with OpenAI. */
const signOutMs = 15_000;
/** As long as OpenAI keeps a device code. */
const signInMs = 15 * 60_000;

type Account = { type: 'chatgpt'; email: string | null; planType: string; workspaceName?: string | null } | { type: string };
type DeviceCode = { verificationUrl: string; userCode: string };

/** As Codex itself names them. */
const plans: Readonly<Record<string, string>> = {
  free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro 200', prolite: 'Pro 100', promax: 'Pro 500',
  team: 'Business', self_serve_business_usage_based: 'Business', self_serve_business_prolite: 'Business Premium',
  business: 'Enterprise', enterprise: 'Enterprise', ent26: 'Enterprise', enterprise_cbp_usage_based: 'Enterprise',
  enterprise_cbp_automation: 'Enterprise (Automation)', edu: 'Edu', edu_plus: 'Edu Plus', edu_pro: 'Edu Pro', unknown: '',
};

function entry(account: Account | null): Omit<AccountEntry, 'id'> {
  if (!account) return { state: 'signed-out' };
  if (!('email' in account)) return { state: 'signed-in', credential: account.type === 'apiKey' ? 'api-key' : 'other' };
  const detail = [account.email, plans[account.planType] ?? account.planType].filter(Boolean).join(' · ');
  return { state: 'signed-in', credential: 'login', ...(detail && { detail }), ...(account.workspaceName && { organization: account.workspaceName }) };
}

const words = (error: Error) => error.message.replace(/\.$/, '');

export function codexProvider(select: () => string | undefined, state: string): AccountProvider {
  const installed = () => {
    const binary = select();
    if (!binary) throw failure(503, notFound(name));
    return binary;
  };

  function signIn(report: SignInReport, id: string, way?: SignInWay): SignInRun {
    const binary = installed();
    const stop = new AbortController();
    const key = Promise.withResolvers<string>(), approved = Promise.withResolvers<void>();
    for (const { promise } of [key, approved]) promise.catch(() => {});
    let callback = '', expected: string | null, advice = '';

    const call = (run: (rpc: CodexRpc) => Promise<unknown>) => codexCall(binary, run, { signal: stop.signal, timeoutMs: signInMs, env: codexAccountEnv(id),
      onNotify(method, { success, error }) {
        if (method !== 'account/login/completed') return;
        if (success) approved.resolve();
        else approved.reject(new CodexError(0, String(error)));
      } });
    async function withLink(rpc: CodexRpc) {
      const { authUrl } = await rpc.call<{ authUrl: string }>('account/login/start', { type: 'chatgpt' });
      const { searchParams } = new URL(authUrl);
      callback = searchParams.get('redirect_uri')!;
      expected = searchParams.get('state');
      report.prompt({ link: authUrl, input: true, message: '点链接登录。登录后网页会打不开，这是正常的：复制它的整条网址，贴到下面。' });
      await approved.promise;
    }
    async function withCode(rpc: CodexRpc) {
      advice = '可以改选「打开链接」。';
      const { verificationUrl, userCode } = await rpc.call<DeviceCode>('account/login/start', { type: 'chatgptDeviceCode' });
      advice = '';
      report.prompt({ link: verificationUrl, code: userCode, message: '打开下面的网页，输入设备码。\n网页要你联系管理员的话，改选「打开链接」。' });
      await approved.promise;
    }
    async function withKey() {
      report.prompt({ input: true, message: '' });
      const apiKey = await key.promise;
      await call(rpc => rpc.call('account/login/start', { type: 'apiKey', apiKey }));
    }
    (way === 'key' ? withKey() : call(way === 'code' ? withCode : withLink)).then(() => {
      markCodexLogin(state, id);
      report.ended(true);
    }).catch(error => {
      if (error instanceof CodexError) report.fail(`${name} 登录失败：${words(error)}。${advice}`);
      report.ended(false);
    });
    return {
      input(text) {
        if (!text) return false;
        if (way === 'key') key.resolve(text);
        else {
          const query = /\?[^#]*/.exec(text)?.[0] ?? '', given = new URLSearchParams(query);
          if (given.get('state') !== expected || !given.has('code') && !given.has('error')) {
            throw failure(400, '这不是这次登录的网址。请复制登录后停住的那一页的整条网址，再贴一次。');
          }
          // Codex reports the login done only once its last page, where this redirects, has been read.
          fetch(new URL(query, callback), { signal: stop.signal }).then(({ body }) => body?.cancel()).catch(() => {});
        }
        return true;
      },
      stop() {
        stop.abort();
        key.reject(stop.signal.reason);
      },
    };
  }

  return {
    name,
    ways,
    async read(signal, ids) {
      const binary = select();
      return Promise.all(ids.map(async id => {
        if (!binary) return { id, state: 'unavailable', reason: notFound(name) };
        try {
          const { account } = await codexCall(binary, rpc => rpc.call<{ account: Account | null }>('account/read'),
            { signal, timeoutMs: readMs, env: codexAccountEnv(id) });
          return { id, ...entry(account) };
        } catch { return { id, state: 'unknown', reason: `无法读取 ${name} 账号状态。` }; }
      }));
    },
    signIn,
    async signOut(signal, id) {
      const binary = installed();
      try { await codexCall(binary, rpc => rpc.call('account/logout'), { signal, timeoutMs: signOutMs, env: codexAccountEnv(id) }); }
      catch { throw failure(502, `无法退出 ${name} 登录。`); }
      markCodexLogin(state, id);
    },
    several: {
      load: () => codexAccounts(state),
      save: accounts => saveAccounts(state, 'codex', accounts),
      create: createCodexAccountDir,
    },
    quota: codexQuota(select),
  };
}
