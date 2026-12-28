import { harnessFacts, isCandidateHarness } from '@polyforge/contract';
import { maxSignInRequestBytes, type createHarnessAccounts, type createHarnessQuota, type Harness, type Sessions } from '@polyforge/session/service';
import { HttpError, json, readJson } from '../http.ts';
import type { PageBindings, PageCall } from './page.ts';

export function harnessAccountPages({ harnessAccounts, harnessQuota, sessions, catalogsChanged }: {
  harnessAccounts: ReturnType<typeof createHarnessAccounts>;
  harnessQuota: ReturnType<typeof createHarnessQuota>;
  sessions: Sessions;
  catalogsChanged<T>(result: T): T;
}) {
  /**
   * Settled before the request's body is read, a command runs or a sign-in is looked up: an account only the owner may
   * touch gives a paired phone nothing, not even whether there is such a sign-in.
   */
  function accountHarness({ params: { harness }, principal }: PageCall): Harness {
    const account = isCandidateHarness(harness) && harnessFacts[harness].account;
    if (!account) throw new HttpError(404, '此 Harness 没有账户。');
    if (account.ownerOnly && principal.kind === 'device') {
      throw new HttpError(403, `配对设备不能查看或操作 ${harnessFacts[harness].displayName} 账户。`);
    }
    return harness;
  }

  async function accountList(call: PageCall) {
    const list = await harnessAccounts.list(accountHarness(call));
    call.verify();
    return json(call.res, 200, list);
  }

  function signInStatus(call: PageCall) {
    const signIn = harnessAccounts.signIn(accountHarness(call), call.token, call.url.searchParams.get('id'));
    return json(call.res, 200, signIn.state === 'done' ? catalogsChanged(signIn) : signIn);
  }

  async function signInAction(call: PageCall) {
    const harness = accountHarness(call);
    const body = await readJson(call.req, maxSignInRequestBytes);
    call.verify();
    const accounts = catalogsChanged(await harnessAccounts.act(harness, call.token, body));
    if (body.action === 'enable') sessions.retryQuota();
    return json(call.res, 200, accounts);
  }

  async function quotaAction(call: PageCall) {
    const harness = accountHarness(call);
    const body = await readJson(call.req, maxSignInRequestBytes);
    // A new interval is a write like any other; a query, which can take half a minute, holds off no maintenance.
    if (body.action === undefined) call.admitWrite();
    call.verify();
    const quota = await harnessQuota.act(harness, body);
    call.verify();
    return json(call.res, 200, quota);
  }

  const pages: PageBindings = {
    'GET /api/settings/accounts/{harness}': accountList,
    'GET /api/settings/accounts/{harness}/sign-in': signInStatus,
    'POST /api/settings/accounts/{harness}/sign-in': signInAction,
    'GET /api/settings/accounts/{harness}/quota': call => json(call.res, 200, harnessQuota.read(accountHarness(call))),
    'POST /api/settings/accounts/{harness}/quota': quotaAction,
  };
  return { pages, quotaAction };
}
