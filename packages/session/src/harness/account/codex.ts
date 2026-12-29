import { randomUUID } from 'node:crypto';
import { firstAccount } from '@polyforge/contract';
import type { AccountEntry } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { codexCall, CodexError, type CodexRpc } from '../../codex-rpc.ts';
import { codexQuota } from '../quota/codex.ts';
import { savedAccounts, saveAccounts } from './saved.ts';
import { notFound, unavailable, type AccountProvider, type SignInReport, type SignInRun } from './sign-in.ts';

const name = 'Codex';
const readMs = 10_000;
/** Codex gives a revoked login 10 seconds with OpenAI. */
const signOutMs = 15_000;
/** As long as OpenAI keeps a device code. */
const signInMs = 15 * 60_000;

type Account = { type: 'chatgpt'; email: string | null; planType: string } | { type: string };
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
  return { state: 'signed-in', credential: 'login', ...(detail && { detail }) };
}

const words = (error: Error) => error.message.replace(/\.$/, '');

/** Not another account, only a mark: an open session whose process began under an older one starts a new process. */
export const codexAccount = (state: string) => ({ key: savedAccounts(state, 'codex').picked ?? firstAccount, name: '新的登录' });

export function codexProvider(select: () => string | undefined, state: string): AccountProvider {
  const installed = () => {
    const binary = select();
    if (!binary) throw failure(503, notFound(name));
    return binary;
  };
  const changed = () => saveAccounts(state, 'codex', { ...savedAccounts(state, 'codex'), picked: randomUUID() });

  function signIn(report: SignInReport): SignInRun {
    const binary = installed();
    const stop = new AbortController(), keyed = new AbortController();
    let apiKey: string | undefined;
    const approved = Promise.withResolvers<void>();
    report.prompt({ input: true, message: '正在取设备码，稍等一下；也可以直接填 API key，点「提交」。' });

    async function withCode(rpc: CodexRpc) {
      const { verificationUrl, userCode } = await rpc.call<DeviceCode>('account/login/start', { type: 'chatgptDeviceCode' });
      if (apiKey === undefined) report.prompt({ link: verificationUrl, code: userCode, input: true, message: '打开链接，输入设备码；或者填 API key，点「提交」。' });
    }
    async function run() {
      try {
        await codexCall(binary, async rpc => {
          await withCode(rpc).catch(error => {
            if (apiKey === undefined) report.prompt({ input: true, message: `拿不到设备码：${words(error)}。可以先在 ChatGPT 的安全设置里打开设备码登录，或在下面填 API key。` });
          });
          await approved.promise;
        }, { signal: AbortSignal.any([stop.signal, keyed.signal]), timeoutMs: signInMs, onNotify(method, { success, error }) {
          if (method !== 'account/login/completed') return;
          if (success) approved.resolve();
          else approved.reject(new CodexError(0, String(error)));
        } });
      } catch (error) { if (apiKey === undefined) throw error; }
      // Codex takes one account request at a time: in the same process the key would wait for OpenAI's device code.
      if (apiKey !== undefined) {
        await codexCall(binary, rpc => rpc.call('account/login/start', { type: 'apiKey', apiKey }), { signal: stop.signal, timeoutMs: signInMs });
      }
      changed();
    }
    run().then(() => report.ended(true), error => {
      if (error instanceof CodexError) report.fail(`${name} 登录失败：${words(error)}。`);
      report.ended(false);
    });
    return {
      input(text) {
        if (!text) return false;
        apiKey = text;
        keyed.abort();
        return true;
      },
      stop: () => stop.abort(),
    };
  }

  return {
    name,
    async read(signal) {
      const binary = select();
      if (!binary) return unavailable(name);
      try {
        const { account } = await codexCall(binary, rpc => rpc.call<{ account: Account | null }>('account/read'), { signal, timeoutMs: readMs });
        return [{ id: firstAccount, ...entry(account) }];
      } catch { return [{ id: firstAccount, state: 'unknown', reason: `无法读取 ${name} 账号状态。` }]; }
    },
    signIn,
    async signOut(signal) {
      const binary = installed();
      try { await codexCall(binary, rpc => rpc.call('account/logout'), { signal, timeoutMs: signOutMs }); }
      catch { throw failure(502, `无法退出 ${name} 登录。`); }
      changed();
    },
    quota: codexQuota(select),
  };
}
